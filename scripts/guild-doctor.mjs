#!/usr/bin/env node
/**
 * `guild-doctor`: 一条命令自检「本机 → 某个 guild 目标」的**出站**链路，按段输出
 * 通过 / 失败 / 跳过。
 *
 * 目标是哪张表决定走哪套协议：
 *
 * - `remote[]`（直连 p2p）：公开 `GET /identity` + 签名 `GET /workspaces`，
 *   公钥配对与入站 trust 表都在本机检查。
 * - `guildServer[]`：Guild Server 没有 `/identity` 或 `/health`，也不回调本节点；
 *   只做签名 `POST /availableNodes`，检查 HTTP 状态、统一信封
 *   `{code, error, traceId, data}` 与 `data.nodes`，并据此检查时钟偏差。
 *
 * 分段（顺序执行，依赖段不可用时标为 skipped，不算失败）：
 *
 *   config  本机 profile 里的目标配置：url、auth、本机私钥；直连目标另含节点公钥
 *   dns     目标主机名解析（IP 字面量时跳过）
 *   tcp     到 host:port 的 TCP 握手
 *   http    remote[]：GET {base}/identity；guildServer[]：协议没有该端点，跳过
 *   clock   本机与目标 Date 头的时钟偏差（签名允许 ±300s；Date 缺失/非法时跳过）
 *   keys    remote[]：本机私钥权限、配置的节点公钥 vs /identity 自报公钥；
 *           guildServer[]：不需要 server 公钥，跳过
 *   sign    remote[]：签一个 GET /workspaces；guildServer[]：签一个
 *           POST /availableNodes 并校验统一信封
 *   pair    remote[]：本机 trust 表是否登记了对端公钥（入站方向，本脚本不探测）；
 *           guildServer[]：server 从不回调，跳过
 *
 * 边界：脚本只读，不创建/修改密钥、profile 或任何文件，也不探测远端到本机的
 * 入站可达性，不伪造入站检查。
 *
 * 段状态：`ok`（已检查且通过）、`failed`（已检查且失败）、`skipped`（未检查/不适用）。
 * 退出码：0 = 没有 failed 段（允许 skipped）；2 = 有 failed 段；
 *         1 = 用法/配置读取/配置校验错误。
 *
 * 用法：
 *   node scripts/guild-doctor.mjs                # 第一个配置的目标
 *   node scripts/guild-doctor.mjs winbox         # 指定目标的 id 或显示名
 *   node scripts/guild-doctor.mjs winbox --json  # 机器可读输出
 *
 * @module dsh-session-guild/scripts/guild-doctor
 */

import { createPrivateKey, createPublicKey } from 'node:crypto'
import { readFileSync, statSync } from 'node:fs'
import { createRequire } from 'node:module'
import { connect as netConnect, isIP } from 'node:net'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { pathToFileURL } from 'node:url'

import { config as runtimeConfig } from '../lib/runtime/config.js'
import { keys } from '../lib/shared/keys.js'
import { common } from '../lib/shared/common.js'
import { endpoints } from '../lib/p2p/endpoints.js'

const MAX_SKEW_SECONDS = 300
const STEP_TIMEOUT_MS = 5000
const DEFAULT_AUTH = 'ed25519'

/** @typedef {import('../types/domain.js').NormalizedConfig} NormalizedConfig */
/** @typedef {import('../types/domain.js').NormalizedTarget} NormalizedTarget */
/** @typedef {import('../types/domain.js').ReceiverSettings} ReceiverSettings */
/** @typedef {'ok' | 'failed' | 'skipped'} SegmentStatus */
/** @typedef {{ name: string, status: SegmentStatus, detail: string, hint?: string }} DoctorSegment */
/** @typedef {{ segments: DoctorSegment[], ok: boolean }} Diagnosis */
/** @typedef {{
 *   json: boolean
 *   help: boolean
 *   config: string | undefined
 *   url: string | undefined
 *   wanted: string | undefined
 * }} DoctorOptions */
/** @typedef {{
 *   file: string
 *   error?: string
 *   publicKeyFile?: string
 *   privateKey?: import('node:crypto').KeyObject
 *   publicKeyBase64?: string
 *   fingerprint?: string
 *   mode?: number
 * }} LocalIdentity */
/** @typedef {{ code: string, error?: unknown, traceId?: unknown }} GuildEnvelope */
/** @typedef {{
 *   ok?: boolean
 *   code?: string
 *   error?: string
 *   traceId?: string
 *   data?: { nodes?: unknown[], [key: string]: unknown }
 *   node?: { id?: string, [key: string]: unknown }
 *   auth?: { algorithm?: string, publicKey?: string, fingerprint?: string, [key: string]: unknown }
 *   [key: string]: unknown
 * }} DoctorBody */
/** @typedef {{
 *   status: number
 *   body: DoctorBody | undefined
 *   text: string
 *   date: string | null
 *   ms: number
 * }} DoctorResponse */
/** @typedef {{
 *   attempted: boolean
 *   response?: DoctorResponse
 *   error?: unknown
 *   path?: string
 * }} ServerProbe */
/** @typedef {{
 *   peer?: NormalizedTarget
 *   receiver?: Partial<ReceiverSettings>
 * }} DoctorRenderContext */

/** jsonbom tree: only these response fields are populated by the Guild Server. */
const GUILD_SERVER_AVAILABLE_NODES_BOM = Object.freeze({
  nodes: Object.freeze({
    id: '',
    name: '',
    description: '',
    groups: Object.freeze([]),
    workspaces: Object.freeze({ id: '', title: '' }),
  }),
})

/**
 * `$DSH_PROFILE_DIR` 优先；否则由 `$DSH_HOME` + `$DSH_PROFILE` 拼出。
 * @returns {string}
 */
function profileDir() {
  if (typeof process.env.DSH_PROFILE_DIR === 'string' && process.env.DSH_PROFILE_DIR.trim() !== '') {
    return process.env.DSH_PROFILE_DIR.trim()
  }
  const home = typeof process.env.DSH_HOME === 'string' && process.env.DSH_HOME.trim() !== ''
    ? process.env.DSH_HOME.trim()
    : join(homedir(), '.dsh')
  const profile = typeof process.env.DSH_PROFILE === 'string' && process.env.DSH_PROFILE.trim() !== ''
    ? process.env.DSH_PROFILE.trim()
    : 'web'
  return join(home, 'profiles', profile)
}

/**
 * The profile's own node_modules carry js-yaml (DSH depends on it), so the
 * doctor needs no package dependency of its own.
 * @param {string} dir - profile directory whose package.json anchors resolution.
 * @returns {{ load(text: string): unknown }}
 */
function loadYaml(dir) {
  const attempts = []
  for (const base of [join(dir, 'package.json'), join(process.cwd(), 'package.json')]) {
    try {
      const require = createRequire(base)
      return unwrap(require('js-yaml'))
    } catch (error) {
      attempts.push(common.errorText(error))
    }
  }
  throw new Error(
    `找不到 js-yaml（已尝试 ${attempts.length} 处）。请从 DSH profile 目录运行 `
    + `（profile 的 node_modules 里有 js-yaml），或设置 DSH_PROFILE_DIR。\n${attempts.join('\n')}`,
  )
}

/**
 * @param {unknown} module - the loaded js-yaml module namespace.
 * @returns {{ load(text: string): unknown }}
 */
function unwrap(module) {
  const candidate = /** @type {{ load?: (text: string) => unknown, default?: { load(text: string): unknown } }} */ (module)
  return typeof candidate?.load === 'function'
    ? /** @type {{ load(text: string): unknown }} */ (candidate)
    : /** @type {{ load(text: string): unknown }} */ (candidate?.default)
}

/**
 * The `session-guild` row out of the profile patch layer. YAML is parsed with
 * the profile's js-yaml; a JSON patch layer (which is valid YAML too) is also
 * accepted natively when js-yaml is unavailable, so CI/unit tests need no
 * dependency. Malformed YAML still surfaces the missing-js-yaml error.
 * @param {string} file - profile patch-layer file.
 * @returns {NormalizedConfig}
 */
function loadGuildRow(file) {
  const text = readFileSync(file, 'utf8')
  let rows
  try {
    rows = loadYaml(dirname(file)).load(text)
  } catch (error) {
    if (!common.errorText(error).startsWith('找不到 js-yaml')) throw error
    try {
      rows = JSON.parse(text)
    } catch {
      throw error
    }
  }
  if (!Array.isArray(rows)) throw new Error(`${file} 不是 YAML 数组（profile patch 层格式）`)
  const row = rows.find(entry => entry?.id === 'session-guild')
  if (row === undefined) throw new Error(`${file} 里没有 id: session-guild 的行`)
  return runtimeConfig.normalizeConfig(row.config)
}

/**
 * One node's configured identity fingerprint without trusting it.
 * @param {NormalizedTarget} peer
 * @returns {ReturnType<typeof keys.parsePublicKey> | undefined}
 */
function configuredPeerKey(peer) {
  if (typeof peer.publicKey === 'string' && peer.publicKey.trim() !== '') {
    return keys.parsePublicKey(peer.publicKey)
  }
  if (typeof peer.publicKeyFile === 'string' && peer.publicKeyFile.trim() !== '') {
    return keys.parsePublicKey(readFileSync(peer.publicKeyFile.trim(), 'utf8'))
  }
  return undefined
}

/**
 * The local identity, read without generating anything.
 * @param {Partial<ReceiverSettings>} [receiver]
 * @returns {LocalIdentity}
 */
function localIdentity(receiver) {
  const file = receiver?.privateKeyFile ?? keys.defaultKeyFile()
  let privateKey
  try {
    privateKey = createPrivateKey(readFileSync(file, 'utf8'))
  } catch (error) {
    return { file, error: `读不到私钥 ${file}：${common.errorText(error)}` }
  }
  const der = createPublicKey(privateKey).export({ type: 'spki', format: 'der' })
  let mode
  try {
    mode = statSync(file).mode & 0o777
  } catch {
    mode = undefined
  }
  return {
    file,
    publicKeyFile: keys.publicKeyFileFor(file),
    privateKey,
    publicKeyBase64: Buffer.from(der).toString('base64url'),
    fingerprint: keys.fingerprintOfDer(der),
    mode,
  }
}

/**
 * @template T
 * @param {Promise<T>} promise
 * @param {number} ms
 * @param {string} label
 * @returns {Promise<T>}
 */
function withTimeout(promise, ms, label) {
  /** @type {ReturnType<typeof setTimeout> | undefined} */
  let timer
  /** @type {Promise<never>} */
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${label} 超时 ${ms}ms`)), ms)
  })
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer))
}

/**
 * @param {string} host
 * @param {number} port
 * @returns {Promise<number>}
 */
async function tcpProbe(host, port) {
  const started = performance.now()
  await withTimeout(new Promise((resolve, reject) => {
    const socket = netConnect({ host, port })
    socket.once('connect', () => {
      socket.destroy()
      resolve()
    })
    socket.once('error', error => {
      socket.destroy()
      reject(error)
    })
  }), STEP_TIMEOUT_MS, `TCP ${host}:${port}`)
  return Math.round(performance.now() - started)
}

/**
 * @param {string} hostname
 * @returns {Promise<{ kind: 'literal' | 'dns', addresses: string[], ms?: number }>}
 */
async function dnsProbe(hostname) {
  if (isIP(hostname) !== 0) return { kind: 'literal', addresses: [hostname] }
  const { lookup } = await import('node:dns/promises')
  const started = performance.now()
  const result = await withTimeout(lookup(hostname, { all: true }), STEP_TIMEOUT_MS, `DNS ${hostname}`)
  return {
    kind: 'dns',
    addresses: result.map(item => item.address),
    ms: Math.round(performance.now() - started),
  }
}

/**
 * Send one JSON request with a bounded timeout.
 * @param {string | URL} url
 * @param {RequestInit} [options]
 * @param {number} [timeoutMs]
 * @returns {Promise<DoctorResponse>}
 */
async function request(url, options = {}, timeoutMs = STEP_TIMEOUT_MS) {
  const started = performance.now()
  const response = await fetch(url, { ...options, signal: AbortSignal.timeout(timeoutMs) })
  const text = await response.text()
  /** @type {DoctorBody | undefined} */
  let body
  try {
    body = JSON.parse(text)
  } catch {
    body = undefined
  }
  return {
    status: response.status,
    body,
    text,
    date: response.headers.get('date'),
    ms: Math.round(performance.now() - started),
  }
}

/**
 * Direct p2p request URL matching the plugin's own composition: the target URL
 * (including any configured pathname) plus the endpoint path template.
 * @param {NormalizedTarget} peer
 * @param {Parameters<typeof endpoints.clientRoute>[1]} endpoint
 * @param {Parameters<typeof endpoints.clientRoute>[2]} [params]
 * @returns {string}
 */
function directEndpointUrl(peer, endpoint, params) {
  const base = String(peer?.url ?? '').replace(/\/+$/u, '')
  return `${base}${endpoints.clientRoute(peer, endpoint, params)}`
}

/**
 * Guild Server absolute URL matching `lib/guild-server/client.js` (`url` + `path` + route).
 * @param {NormalizedTarget} peer
 * @param {string} route
 * @returns {URL}
 */
function guildServerUrl(peer, route) {
  const base = `${String(peer?.url ?? '').replace(/\/+$/u, '')}${peer?.path ?? ''}`
  return new URL(`${base}${route.startsWith('/') ? route : `/${route}`}`)
}

/**
 * A Guild Server response body is the unified `{code, error, traceId, data}` envelope.
 * @param {unknown} payload
 * @returns {payload is GuildEnvelope}
 */
function isGuildEnvelope(payload) {
  return payload !== null
    && typeof payload === 'object'
    && !Array.isArray(payload)
    && typeof /** @type {Record<string, unknown>} */ (payload).code === 'string'
}

/**
 * Compact, bounded envelope facts for diagnostics.
 * @param {GuildEnvelope} body
 * @returns {string}
 */
function envelopeSummary(body) {
  const parts = [`code=${JSON.stringify(body.code)}`]
  if (typeof body.error === 'string' && body.error.trim() !== '') {
    parts.push(`error=${body.error.trim().slice(0, 200)}`)
  }
  if (typeof body.traceId === 'string' && body.traceId.trim() !== '') {
    parts.push(`traceId=${body.traceId.trim().slice(0, 100)}`)
  }
  return parts.join(' ')
}

/**
 * Turn a rejected signed direct request into the segment that is actually broken.
 * @param {number} status
 * @param {{ error?: unknown } | null | undefined} body
 * @returns {string}
 */
function explainSignatureFailure(status, body) {
  const text = String(body?.error ?? '')
  if (status === 404) {
    return '节点没有该直连 guild 控制端点：核对 remote[].path/paths 与目标 receiver 注册路径、receiver.enabled 或反向代理前缀；Guild Server 不提供 /identity 或 /workspaces'
  }
  if (/缺少 X-Guild-Auth/u.test(text)) {
    return '本机出站请求没带 X-Guild-Auth：检查插件版本，X-Guild-Auth 应为 method.path.bodyhash.timestamp'
  }
  if (/认证令牌格式错误/u.test(text)) {
    return '节点解析不了 X-Guild-Auth：期望 <METHOD>.<path+query>.<bodyhash>.<timestamp>，检查中间层是否改写了请求头'
  }
  if (/不在受信任公钥列表中/u.test(text)) {
    return '目标节点没有登记本机节点：把本机 node-key.pub 写进该节点的 remote[].publicKey，并确认 id 等于本机 receiver.nodeId'
  }
  if (/timestamp 超出允许的时钟偏差范围/u.test(text)) {
    return '节点时钟与本机偏差超过 300 秒：先对时（NTP），签名才可能通过'
  }
  if (/signature 验证失败/u.test(text)) {
    return '节点用登记的公钥验签失败：节点保存的不是本机这对密钥的公钥，或 X-Guild-Auth/X-Guild-Signature 被改写'
  }
  if (/缺少 X-Guild-Node/u.test(text)) {
    return '本机 receiver.nodeId 为空：出站请求没带 X-Guild-Node'
  }
  return `节点拒绝：HTTP ${status} ${text}`
}

/**
 * Turn a failed Guild Server response into a hint about what to fix. Guild
 * Server has no direct-p2p routes or `/health`: only its own unified envelope
 * and API prefix matter.
 * @param {number} status
 * @param {unknown} body
 * @param {string} [path]
 * @returns {string}
 */
function explainGuildServerFailure(status, body, path = '/availableNodes') {
  const envelope = isGuildEnvelope(body) ? body : undefined
  const wireCode = envelope?.code
  const detail = typeof envelope?.error === 'string' ? envelope.error : ''
  if (status === 404 || wireCode === 'not-found') {
    return `Guild Server 没有该路径（${path}）：核对 guildServer[].path（默认 /guild-remote/v1）与 server API 前缀、反向代理是否透传；server 不提供 /identity 或 /health`
  }
  if (status === 401 || status === 403 || wireCode === 'unauthorized' || wireCode === 'forbidden'
    || /不在受信任公钥|signature 验证失败|timestamp|时钟|签名|缺少 X-Guild|认证令牌/u.test(detail)) {
    return 'Guild Server 未接受本机签名：确认 server 侧已登记本机当前 node-key.pub 公钥，顶层 auth 与私钥一致、时钟偏差 ≤300s，并检查 X-Guild-Node 等于本机 receiver.nodeId'
  }
  if (status >= 500 || wireCode === 'server') {
    return 'Guild Server 服务端错误：检查 server 日志与 traceId，稍后重试；不要用 /health 判断 server 可用性'
  }
  if (wireCode === 'protocol') {
    return 'Guild Server 响应协议不兼容：检查 server 版本与 guildServer[].path'
  }
  return `核对 guildServer[].url/path、server 版本、本机公钥登记与服务器日志${detail === '' ? '' : `（${detail.slice(0, 120)}）`}`
}

/**
 * Evaluate the clock skew from a target Date header. Malformed/missing Date
 * headers are skipped (cannot judge skew) and never produce NaN output.
 * @param {string | null | undefined} peerDate - raw Date header.
 * @param {number} [now] - current epoch ms.
 * @returns {{ status: 'ok'|'failed'|'skipped', detail: string, hint?: string }}
 */
function evaluateClock(peerDate, now = Date.now()) {
  if (typeof peerDate !== 'string' || peerDate.trim() === '') {
    return { status: 'skipped', detail: '跳过（未拿到目标 Date 头，无法判断时钟偏差）' }
  }
  const parsed = Date.parse(peerDate)
  if (!Number.isFinite(parsed)) {
    return {
      status: 'skipped',
      detail: `跳过（目标 Date 头无法解析：${JSON.stringify(peerDate.slice(0, 64))}，无法判断时钟偏差）`,
    }
  }
  const skew = Math.round((parsed - now) / 1000)
  const ok = Math.abs(skew) <= MAX_SKEW_SECONDS
  const detail = `本机 vs 目标偏差 ${skew >= 0 ? '+' : ''}${skew}s（签名允许 ±${MAX_SKEW_SECONDS}s）`
  return ok
    ? { status: 'ok', detail }
    : {
        status: 'failed',
        detail,
        hint: '偏差超限：对时（NTP）后重试，否则签名一定会被拒',
      }
}

/**
 * Run every segment for one target. Read-only; no file/profile changes.
 * @param {{
 *   peer?: NormalizedTarget
 *   settings?: Partial<NormalizedConfig>
 *   receiver?: Partial<ReceiverSettings>
 * }} [context]
 * @returns {Promise<Diagnosis>}
 */
async function diagnose({ peer, settings = {}, receiver } = {}) {
  /** @type {DoctorSegment[]} */
  const segments = []
  /**
   * @param {string} name
   * @param {SegmentStatus} status
   * @param {string} detail
   * @param {string} [hint]
   */
  const push = (name, status, detail, hint) => {
    segments.push({
      name,
      status,
      detail,
      ...(hint === undefined ? {} : { hint }),
    })
  }
  const done = () => ({
    segments,
    ok: !segments.some(segment => segment.status === 'failed'),
  })

  /** @type {NormalizedTarget} */
  const target = /** @type {NormalizedTarget} */ (peer ?? {})
  const kind = target.kind === 'server'
    || (target.kind === undefined
      && Array.isArray(settings.guildServer)
      && settings.guildServer.some(entry => entry?.id === target.id))
    ? 'server'
    : 'direct'
  /** @type {Partial<ReceiverSettings>} */
  const receiverSettings = receiver ?? settings.receiver ?? {}
  const rawAuth = settings.auth
  const auth = rawAuth === undefined ? DEFAULT_AUTH : rawAuth
  const authValid = auth === 'ed25519' || auth === 'rsa'
  const identity = localIdentity(receiverSettings)

  const configProblems = []
  if (!authValid) {
    configProblems.push(
      auth === null
        ? 'auth 无效（normalizeConfig 返回 null）：顶层 auth 只能是 ed25519 或 rsa；当前配置值未通过校验'
        : `auth "${String(auth)}" 无效：只能是 ed25519 或 rsa`,
    )
  }
  if (identity?.error !== undefined) configProblems.push(identity.error)

  const rawUrl = typeof target.url === 'string' ? target.url.trim() : ''
  let url
  let urlProblem
  if (rawUrl === '') {
    if (kind === 'server') {
      urlProblem = `guildServer[] (${String(target.id ?? '?')}) 缺少出站 url`
      configProblems.push(urlProblem)
    }
  } else {
    try {
      url = new URL(rawUrl)
      if (url.protocol !== 'http:' && url.protocol !== 'https:') {
        urlProblem = `${kind === 'server' ? 'guildServer' : 'remote'}[] (${String(target.id ?? '?')}) 的出站 url 必须使用 http:// 或 https://`
        configProblems.push(urlProblem)
        url = undefined
      }
    } catch (error) {
      urlProblem = `${kind === 'server' ? 'guildServer' : 'remote'}[] (${String(target.id ?? '?')}) 的出站 url 无效：${common.errorText(error)}`
      configProblems.push(urlProblem)
    }
  }

  let peerKey
  let peerKeyError
  if (kind === 'direct') {
    if (target.publicKey !== undefined || target.publicKeyFile !== undefined) {
      try {
        peerKey = configuredPeerKey(target)
      } catch (error) {
        peerKeyError = `节点公钥无法解析：${common.errorText(error)}`
        configProblems.push(peerKeyError)
      }
    }
  } else if (target.publicKey !== undefined || target.publicKeyFile !== undefined) {
    configProblems.push(
      `guildServer[] (${String(target.id ?? '?')}) 不应设置 publicKey/publicKeyFile：`
      + 'Guild Server 从不回调本节点；需要受信任入站节点时请放到 remote[]',
    )
  }

  const inboundOnly = kind === 'direct' && rawUrl === ''
  if (inboundOnly && peerKey === undefined && peerKeyError === undefined) {
    configProblems.push(
      `remote[] (${String(target.id ?? '?')}) 既没有出站 url 也没有 publicKey/publicKeyFile：该条目无法用于出站或入站`,
    )
  }

  const authLabel = authValid
    ? auth
    : auth === null
      ? '无效（normalizeConfig 返回 null）'
      : `无效（${String(auth)}）`
  const identityLabel = identity?.error !== undefined
    ? `本机私钥 ${identity.file} 不可用：${identity.error}`
    : `本机私钥 ${identity.file}${identity.mode === undefined ? '' : ` mode=${identity.mode.toString(8)}`}`
  const keyLabel = kind === 'server'
    ? 'Guild Server 不需要节点公钥（server 不回调本节点）'
    : peerKey !== undefined
      ? `节点公钥 ${peerKey.fingerprint.slice(0, 12)}…`
      : peerKeyError !== undefined
        ? '节点公钥无法解析'
        : '节点公钥未配置（仅出站调用；keys 段跳过节点自报公钥比对）'
  const configDetail = `auth=${authLabel} node=${String(receiverSettings.nodeId ?? '')}；${identityLabel}；${keyLabel}`

  if (configProblems.length > 0) {
    push('config', 'failed', configProblems.join('；'))
  } else if (inboundOnly) {
    push(
      'config',
      'skipped',
      `remote[] (${String(target.id ?? '?')}) 没有出站 url（仅入站信任条目）；${configDetail}；`
      + 'guild-doctor 只诊断本机出站链路，跳过网络检查',
    )
  } else {
    push('config', 'ok', configDetail)
  }

  const LATER_SEGMENTS = ['dns', 'tcp', 'http', 'clock', 'keys', 'sign', 'pair']

  if (inboundOnly) {
    for (const name of LATER_SEGMENTS) {
      push(
        name,
        'skipped',
        `跳过（remote[] (${String(target.id ?? '?')}) 没有出站 url：该条目只用于入站信任，guild-doctor 只诊断本机出站链路）`,
      )
    }
    return done()
  }

  if (url === undefined) {
    const reason = urlProblem ?? '目标没有有效的出站 url'
    for (const name of LATER_SEGMENTS) push(name, 'skipped', `跳过（${reason}）`)
    return done()
  }

  // ── dns ───────────────────────────────────────────────────────────────────
  const host = url.hostname.replace(/^\[|\]$/gu, '')
  const port = Number(url.port === '' ? (url.protocol === 'https:' ? 443 : 80) : url.port)
  let dnsOk = true
  try {
    const resolved = await dnsProbe(host)
    push(
      'dns',
      'ok',
      resolved.kind === 'literal'
        ? `${host} 是 IP 字面量，不依赖 DNS`
        : `${host} → ${resolved.addresses.join(', ')} (${resolved.ms}ms)`,
    )
  } catch (error) {
    dnsOk = false
    push('dns', 'failed', common.errorText(error), '检查主机名拼写、/etc/hosts 或内网 DNS；也可以用 IP 直连')
  }

  // ── tcp ───────────────────────────────────────────────────────────────────
  let tcpOk = false
  if (!dnsOk) {
    push('tcp', 'skipped', '跳过（DNS 失败）')
  } else {
    try {
      const ms = await tcpProbe(host, port)
      tcpOk = true
      push('tcp', 'ok', `TCP ${host}:${port} 连通 (${ms}ms)`)
    } catch (error) {
      const code = error?.code ?? common.errorText(error)
      push(
        'tcp',
        'failed',
        `TCP ${host}:${port} 失败：${code}`,
        code === 'ECONNREFUSED'
          ? '端口没人监听：节点 DSH 没起、receiver.listen 端口不对，或被防火墙拒绝'
          : '检查节点是否开机、防火墙入站规则、是否在同一 LAN/VPN',
      )
    }
  }

  let peerDate
  let peerFacts

  if (kind === 'direct') {
    // ── http (direct p2p: public GET /identity) ──────────────────────────────
    if (!tcpOk) {
      push('http', 'skipped', '跳过（TCP 不通）')
    } else {
      let identityUrl
      try {
        identityUrl = directEndpointUrl(target, 'identity')
        const result = await request(identityUrl)
        peerDate = result.date
        if (result.status === 200 && result.body?.ok === true) {
          peerFacts = result.body
          push(
            'http',
            'ok',
            `GET ${identityUrl} → 200 (${result.ms}ms) node=${peerFacts.node?.id} auth=${peerFacts.auth?.algorithm}`
            + (peerFacts.auth?.publicKey === undefined ? '' : `，公钥 ${peerFacts.auth?.fingerprint?.slice(0, 12)}…`),
          )
        } else {
          const hint = result.status === 404
            ? '端口通但没有挂直连 guild 路由：核对 remote[].path/paths 与目标 receiver 注册路径、receiver.enabled 与反向代理前缀'
            : result.status === 200
              ? '节点 /identity 响应不是 {ok:true,...}：检查两端插件版本与路径前缀'
              : undefined
          push('http', 'failed', `GET ${identityUrl} → HTTP ${result.status} ${result.text.slice(0, 160)}`, hint)
        }
      } catch (error) {
        push('http', 'failed', `GET ${identityUrl ?? 'identity'} 失败：${common.errorText(error)}`, '节点可能只开了 GUI 端口但没挂 guild 路由')
      }
    }
  } else {
    // ── http (Guild Server has no public /identity or /health) ───────────────
    if (!tcpOk) {
      push('http', 'skipped', '跳过（TCP 不通）')
    } else {
      push(
        'http',
        'skipped',
        '跳过（Guild Server 协议没有公开 GET /identity 或 GET /workspaces；协议探活由签名 POST /availableNodes 在 sign 段完成）',
      )
    }
  }

  // For Guild Server the signed probe provides the response Date header and
  // the sign segment result, so run it before clock/keys/sign are rendered.
  let serverProbe
  if (kind === 'server') {
    serverProbe = { attempted: false, response: undefined, error: undefined, path: undefined }
    if (tcpOk && authValid && identity?.error === undefined) {
      serverProbe.attempted = true
      try {
        const targetUrl = guildServerUrl(target, '/availableNodes')
        const path = `${targetUrl.pathname}${targetUrl.search}`
        serverProbe.path = path
        const bodyText = JSON.stringify({ bom: GUILD_SERVER_AVAILABLE_NODES_BOM })
        const headers = keys.signRequest({
          nodeId: receiverSettings.nodeId,
          privateKey: identity.privateKey,
          method: 'POST',
          path,
          body: bodyText,
        })
        const result = await request(targetUrl.href, {
          method: 'POST',
          headers: {
            accept: 'application/json',
            'content-type': 'application/json',
            ...headers,
          },
          body: bodyText,
        })
        serverProbe.response = result
        peerDate = result.date
      } catch (error) {
        serverProbe.error = error
      }
    }
  }

  // ── clock ─────────────────────────────────────────────────────────────────
  const clock = evaluateClock(peerDate)
  push('clock', clock.status, clock.detail, clock.hint)

  // ── keys ──────────────────────────────────────────────────────────────────
  if (kind === 'server') {
    push(
      'keys',
      'skipped',
      '跳过（Guild Server 不提供 /identity，也不需要 server 公钥；本机出站签名由 server 侧登记的本节点公钥验证）',
    )
  } else if (identity?.error !== undefined) {
    push('keys', 'skipped', '跳过（本机私钥不可用，无法比对节点自报公钥）')
  } else if (peerKeyError !== undefined) {
    push('keys', 'skipped', '跳过（配置的节点公钥无法解析）')
  } else if (peerKey === undefined) {
    push(
      'keys',
      'skipped',
      `跳过（remote[] (${String(target.id ?? '?')}) 未配置 publicKey/publicKeyFile：只有出站调用，无法比对节点自报公钥）`,
    )
  } else if (peerFacts === undefined) {
    push('keys', 'skipped', '跳过（未取得节点 /identity 响应，无法比对配置的节点公钥与节点自报公钥）')
  } else if (peerFacts?.auth?.publicKey === undefined) {
    push('keys', 'skipped', '跳过（节点 /identity 未公开 auth.publicKey，无法比对配置的节点公钥）')
  } else {
    let reported
    try {
      reported = keys.parsePublicKey(peerFacts.auth.publicKey)
    } catch (error) {
      reported = undefined
      push('keys', 'failed', `节点 /identity 的公钥无法解析：${common.errorText(error)}`)
    }
    if (reported !== undefined) {
      const match = reported.fingerprint === peerKey.fingerprint
      push(
        'keys',
        match ? 'ok' : 'failed',
        `本机 ${identity.fingerprint.slice(0, 12)}…；配置的节点公钥 ${peerKey.fingerprint.slice(0, 12)}…；`
        + `节点自报 ${reported.fingerprint.slice(0, 12)}… ${match ? '一致' : '不一致'}`,
        match ? undefined : '配置里保存的节点公钥不是节点当前私钥的公钥：重新取 node-key.pub 更新本机 remote[].publicKey',
      )
    }
  }

  // ── sign ──────────────────────────────────────────────────────────────────
  if (kind === 'direct') {
    if (identity?.error !== undefined) {
      push('sign', 'skipped', '跳过（本机没有可用的 Ed25519/RSA 私钥）')
    } else if (!authValid) {
      push('sign', 'skipped', '跳过（auth 无效，无法签名）')
    } else if (!tcpOk) {
      push('sign', 'skipped', '跳过（TCP 不通）')
    } else {
      const path = endpoints.clientRoute(target, 'workspaces')
      try {
        const headers = keys.signRequest({
          nodeId: receiverSettings.nodeId,
          privateKey: identity.privateKey,
          method: 'GET',
          path,
        })
        const result = await request(directEndpointUrl(target, 'workspaces'), { headers })
        if (result.status === 200 && result.body?.ok === true) {
          push('sign', 'ok', `签名 GET ${path} → 200（节点接受本机签名）`)
        } else if (result.status === 503 && result.body?.code === 'server') {
          push('sign', 'ok', `签名 GET ${path} → 503（节点已接受本机签名，但未挂载 workspaceRegistry）`)
        } else {
          push(
            'sign',
            'failed',
            `签名 GET ${path} → HTTP ${result.status}：${result.body?.error ?? result.text.slice(0, 160)}`,
            explainSignatureFailure(result.status, result.body),
          )
        }
      } catch (error) {
        push('sign', 'failed', `签名请求失败：${common.errorText(error)}`)
      }
    }
  } else if (identity?.error !== undefined) {
    push('sign', 'skipped', '跳过（本机没有可用的 Ed25519/RSA 私钥）')
  } else if (!authValid) {
    push('sign', 'skipped', '跳过（auth 无效，无法签名）')
  } else if (!tcpOk) {
    push('sign', 'skipped', '跳过（TCP 不通）')
  } else if (!serverProbe?.attempted) {
    push('sign', 'skipped', '跳过（没有可执行的 Guild Server 签名探针）')
  } else if (serverProbe.error !== undefined || serverProbe.response === undefined) {
    push(
      'sign',
      'failed',
      `签名 POST ${serverProbe.path ?? '/availableNodes'} 失败：${common.errorText(serverProbe.error ?? '没有响应')}`,
      '检查 guildServer[].url/path、网络与 TLS 配置，以及 server 是否在运行',
    )
  } else {
    const result = serverProbe.response
    const path = serverProbe.path ?? '/availableNodes'
    const envelope = isGuildEnvelope(result.body)
    if (result.status >= 200 && result.status < 300) {
      if (!envelope) {
        push(
          'sign',
          'failed',
          `签名 POST ${path} → HTTP ${result.status}：响应不是 Guild Server 统一信封 {code, error, traceId, data}`
          + (result.text.trim() === '' ? '' : `（${result.text.trim().slice(0, 160)}）`),
          '核对 guildServer[].path 与 server API 前缀、反向代理是否改写响应，以及 server 版本',
        )
      } else if (result.body.code !== '') {
        push(
          'sign',
          'failed',
          `签名 POST ${path} → HTTP ${result.status}，统一信封 ${envelopeSummary(result.body)}`,
          explainGuildServerFailure(result.status, result.body, path),
        )
      } else if (!Array.isArray(result.body.data?.nodes)) {
        push(
          'sign',
          'failed',
          `签名 POST ${path} → HTTP ${result.status}，统一信封 code="" 但 data.nodes 不是数组`,
          'Guild Server 的 /availableNodes 应返回 data.nodes 数组；检查 server 版本与路径前缀',
        )
      } else {
        push(
          'sign',
          'ok',
          `签名 POST ${path} → HTTP ${result.status}，统一信封 {code:"", data.nodes=${result.body.data.nodes.length}}`
          + '（server 接受本机签名；Guild Server 不需要 server 公钥/trust 表）',
        )
      }
    } else {
      const bodyText = envelope
        ? `，统一信封 ${envelopeSummary(result.body)}`
        : result.text.trim() === ''
          ? ''
          : `：${result.text.trim().slice(0, 160)}`
      push(
        'sign',
        'failed',
        `签名 POST ${path} → HTTP ${result.status}${bodyText}`,
        explainGuildServerFailure(result.status, result.body, path),
      )
    }
  }

  // ── pair ──────────────────────────────────────────────────────────────────
  if (kind === 'server') {
    push(
      'pair',
      'skipped',
      '跳过（Guild Server 从不回调本节点；报告经本机到该 server 的出站 SSE /events 事件流与对账取回，不需要本机 receiver.trustedNodes 登记 server）',
    )
  } else {
    const trusted = (receiverSettings.trustedNodes ?? []).find(entry => entry.id === target.id)
    const peerKnown = trusted !== undefined
      && (trusted.publicKey !== undefined || trusted.publicKeyFile !== undefined)
    push(
      'pair',
      peerKnown ? 'ok' : 'failed',
      peerKnown
        ? `本机 trust 表已登记 ${String(target.id ?? '?')} 的公钥（入站可验签）；doctor 只检查本机配置与出站链路，不探测节点能否回调本机`
        : `本机 trust 表没有 ${String(target.id ?? '?')} 的公钥：节点即使验签通过，本机也无法校验节点入站请求的签名`,
      peerKnown ? undefined : `remote[] 里给 ${String(target.id ?? '?')} 加 publicKey/publicKeyFile`,
    )
  }

  return done()
}

/**
 * Human-readable output, one line per segment.
 * @param {DoctorRenderContext} context
 * @param {Diagnosis} diagnosis
 * @returns {string}
 */
function render(context, diagnosis) {
  const pad = name => name.padEnd(6, ' ')
  const mark = { ok: '✔', failed: '✖', skipped: '⊘' }
  const peerUrl = context.peer?.url ?? '无出站 url'
  const kindLabel = context.peer?.kind === 'server' ? ' [guild-server]' : ''
  const lines = [
    `guild-doctor  ${new Date().toISOString()}  ${context.receiver?.nodeId ?? '?'} → ${context.peer?.id ?? '?'}${kindLabel} (${peerUrl})`,
  ]
  for (const segment of diagnosis.segments) {
    lines.push(`${mark[segment.status] ?? '?'} ${pad(segment.name)} ${segment.detail}`)
    if (segment.hint !== undefined) lines.push(`           ↳ 提示：${segment.hint}`)
  }
  const failed = diagnosis.segments.filter(segment => segment.status === 'failed')
  const skipped = diagnosis.segments.filter(segment => segment.status === 'skipped')
  if (failed.length > 0) {
    lines.push(`结果: 不通 — 第一个失败段是 ${failed[0].name}`)
  } else if (skipped.length > 0) {
    lines.push(
      `结果: 通过（${skipped.length} 段 skipped：${skipped.map(segment => segment.name).join(', ')}；`
      + '跳过不表示该项通过，也不影响退出码）',
    )
  } else {
    lines.push('结果: 通（可以 guild_list_workspaces / guild_publish_commission）')
  }
  return lines.join('\n')
}

const USAGE = `用法: node scripts/guild-doctor.mjs [<node>] [--json] [--config <file>] [--url <url>]

  <node>           remote[]/guildServer[] 里的 id 或显示名；省略时取第一个
  --json           输出机器可读 JSON（适合塞进监控/CI）
  --config <file>  profile patch 文件；默认 $DSH_PROFILE_DIR/cordis.patch.yml
  --url <url>      临时覆盖目标节点的 url，用来试另一个地址/端口而不用改 profile
  --help           打印本说明

  目标类型由所在表决定：remote[] 走直连协议（GET /identity + 签名 GET /workspaces），
  guildServer[] 走 Guild Server 协议（签名 POST /availableNodes + 统一信封）。
  只读出站诊断：不探测远端到本机的入站可达性，也不检查 Guild Server 的 /health。`

/**
 * Minimal flag parser: one positional node id plus long options.
 * @param {string[]} argv
 * @returns {DoctorOptions}
 */
function parseArgs(argv) {
  /** @type {DoctorOptions} */
  const options = { json: false, help: false, config: undefined, url: undefined, wanted: undefined }
  for (let index = 0; index < argv.length; index += 1) {
    const value = argv[index]
    if (value === '--json') options.json = true
    else if (value === '--help' || value === '-h') options.help = true
    else if (value === '--config') options.config = argv[++index]
    else if (value === '--url') options.url = argv[++index]
    else if (!value.startsWith('--')) options.wanted = value
  }
  if (options.config === '' || options.config === undefined && argv.includes('--config')) {
    throw new Error('--config 需要一个文件路径')
  }
  if (options.url === '' || options.url === undefined && argv.includes('--url')) {
    throw new Error('--url 需要一个 http(s) 地址')
  }
  return options
}

/** @returns {Promise<void>} */
async function main() {
  let options
  try {
    options = parseArgs(process.argv.slice(2))
  } catch (error) {
    console.error(`guild-doctor: ${common.errorText(error)}\n\n${USAGE}`)
    process.exit(1)
  }
  if (options.help) {
    console.log(USAGE)
    process.exit(0)
  }
  const configFile = options.config ?? join(profileDir(), 'cordis.patch.yml')
  const wanted = options.wanted

  let settings
  try {
    settings = loadGuildRow(configFile)
  } catch (error) {
    console.error(`guild-doctor: 读取 ${configFile} 失败：${common.errorText(error)}`)
    process.exit(1)
  }
  const configProblems = [
    ...settings.configErrors,
    ...settings.remoteErrors,
    ...settings.guildServerErrors,
    ...settings.receiverErrors,
  ]
  if (configProblems.length > 0) {
    console.error(`guild-doctor: 配置有误：\n- ${configProblems.join('\n- ')}`)
    process.exit(1)
  }
  const targets = [...settings.remote, ...settings.guildServer]
  const peer = wanted === undefined
    ? targets[0]
    : targets.find(entry => entry.id === wanted || entry.name === wanted)
  if (peer === undefined) {
    console.error(`guild-doctor: 配置里没有 "${wanted ?? ''}"${targets.length === 0 ? '（remote/guildServer 都为空）' : `；可选：${targets.map(entry => entry.id).join(', ')}`}`)
    process.exit(1)
  }
  let target = peer
  if (options.url !== undefined) {
    let parsed
    try {
      parsed = new URL(options.url)
    } catch {
      console.error(`guild-doctor: --url 不是合法地址：${options.url}`)
      process.exit(1)
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      console.error('guild-doctor: --url 只接受 http:// 或 https://')
      process.exit(1)
    }
    target = { ...peer, url: `${parsed.protocol}//${parsed.host}` }
  }

  const diagnosis = await diagnose({ peer: target, settings, receiver: settings.receiver })
  console.log(options.json
    ? JSON.stringify({
        at: new Date().toISOString(),
        config: configFile,
        local: { id: settings.receiver.nodeId, auth: settings.auth },
        node: { id: target.id, name: target.name, url: target.url, kind: target.kind },
        ok: diagnosis.ok,
        segments: diagnosis.segments,
      }, null, 2)
    : render({ peer: target, receiver: settings.receiver }, diagnosis))
  process.exit(diagnosis.ok ? 0 : 2)
}

export {
  diagnose,
  render,
  parseArgs,
  loadGuildRow,
  evaluateClock,
  explainSignatureFailure,
  explainGuildServerFailure,
}

const invokedPath = process.argv[1] === undefined ? undefined : pathToFileURL(process.argv[1]).href
if (invokedPath === import.meta.url) {
  main().catch(error => {
    console.error(`guild-doctor: ${String(error?.stack ?? error)}`)
    process.exit(1)
  })
}
