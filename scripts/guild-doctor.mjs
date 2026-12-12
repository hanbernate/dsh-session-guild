#!/usr/bin/env node
/**
 * `guild-doctor`: 一条命令自检「本机 → 某个 guild 对端」的链路，按段输出失败位置。
 *
 * 分段（顺序执行，某段失败时后续依赖段会明确标注“跳过”）：
 *
 *   config  本机 profile 里的 peer 配置：url、auth、本机私钥、对端公钥
 *   dns     对端主机名解析（IP 字面量时跳过）
 *   tcp     到 host:port 的 TCP 握手
 *   http    GET {base}/identity（公开端点）：对端 nodeId、auth、公钥
 *   clock   本机与对端 Date 头的时钟偏差（签名允许 ±300s）
 *   keys    本机私钥权限；配置里的对端公钥 vs 对端 /identity 的公钥
 *   sign    用本机私钥签一个 GET /health：对端真的验签通过才算配对成立
 *   pair    回程配置（本机 trust 表里的对端公钥）+ 说明报告走哪条连接回来
 *
 * 退出码：0 = 全通；2 = 有段失败；1 = 用法/配置读取错误。
 *
 * 用法：
 *   node scripts/guild-doctor.mjs                # 第一个配置的 peer
 *   node scripts/guild-doctor.mjs winbox         # 指定 peer id 或显示名
 *   node scripts/guild-doctor.mjs winbox --json  # 机器可读输出
 *
 * 只读：本脚本不会创建/修改密钥、profile 或任何文件。
 * @module dsh-session-guild/scripts/guild-doctor
 */

import { createHash, createPrivateKey, createPublicKey } from 'node:crypto'
import { readFileSync, statSync } from 'node:fs'
import { createRequire } from 'node:module'
import { connect as netConnect } from 'node:net'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { isIP } from 'node:net'

import { normalizeConfig } from '../lib/config.js'
import {
  defaultKeyFile,
  fingerprintOfDer,
  parsePublicKey,
  publicKeyFileFor,
  signRequest,
} from '../lib/remote/keys.js'

const MAX_SKEW_SECONDS = 300
const STEP_TIMEOUT_MS = 5000

/** `$DSH_PROFILE_DIR` 优先；否则由 `$DSH_HOME` + `$DSH_PROFILE` 拼出。 */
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
 */
function loadYaml(dir) {
  const attempts = []
  for (const base of [join(dir, 'package.json'), join(process.cwd(), 'package.json')]) {
    try {
      const require = createRequire(base)
      return unwrap(require('js-yaml'))
    } catch (error) {
      attempts.push(String(error?.message ?? error))
    }
  }
  throw new Error(
    `找不到 js-yaml（已尝试 ${attempts.length} 处）。请从 DSH profile 目录运行 `
    + `（profile 的 node_modules 里有 js-yaml），或设置 DSH_PROFILE_DIR。\n${attempts.join('\n')}`,
  )
}

function unwrap(module) {
  return typeof module?.load === 'function' ? module : module?.default
}

/** The `session-guild` row out of the profile patch layer. */
function loadGuildRow(file) {
  const text = readFileSync(file, 'utf8')
  const rows = loadYaml(join(file, '..')).load(text)
  if (!Array.isArray(rows)) throw new Error(`${file} 不是 YAML 数组（profile patch 层格式）`)
  const row = rows.find(entry => entry?.id === 'session-guild')
  if (row === undefined) throw new Error(`${file} 里没有 id: session-guild 的行`)
  return normalizeConfig(row.config)
}

/** One peer's configured identity fingerprint without trusting it. */
function configuredPeerKey(peer) {
  if (typeof peer.publicKey === 'string' && peer.publicKey.trim() !== '') {
    return parsePublicKey(peer.publicKey)
  }
  if (typeof peer.publicKeyFile === 'string' && peer.publicKeyFile.trim() !== '') {
    return parsePublicKey(readFileSync(peer.publicKeyFile.trim(), 'utf8'))
  }
  return undefined
}

/** The local identity, read without generating anything. */
function localIdentity(control) {
  const file = control.privateKeyFile ?? defaultKeyFile()
  let privateKey
  try {
    privateKey = createPrivateKey(readFileSync(file, 'utf8'))
  } catch (error) {
    return { file, error: `读不到私钥 ${file}：${String(error?.message ?? error)}` }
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
    publicKeyFile: publicKeyFileFor(file),
    privateKey,
    publicKeyBase64: Buffer.from(der).toString('base64url'),
    fingerprint: fingerprintOfDer(der),
    mode,
  }
}

function withTimeout(promise, ms, label) {
  let timer
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${label} 超时 ${ms}ms`)), ms)
  })
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer))
}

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

/** Send one JSON request with a bounded timeout. */
async function request(url, options = {}, timeoutMs = STEP_TIMEOUT_MS) {
  const started = performance.now()
  const response = await fetch(url, { ...options, signal: AbortSignal.timeout(timeoutMs) })
  const text = await response.text()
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

/** Turn a rejected signed request into the segment that is actually broken. */
function explainSignatureFailure(status, body) {
  const text = String(body?.error ?? '')
  if (status === 404) {
    return '对端该端口上没有 guild 控制路由：端口不对、control.enabled 未开，或反向代理没放行 /guild-remote'
  }
  if (/presented no Authorization: Bearer token/u.test(text)) {
    return '对端仍是 auth: static，没有切到 ed25519：在对端 control.auth 改为 ed25519（并配 privateKeyFile）后热重载/重启'
  }
  if (/is not in the trusted public-key list/u.test(text)) {
    return '对端已是 ed25519，但没有登记本机公钥：把本机 node-key.pub 写进对端 peers[].publicKey（或 control.peers[].publicKey）'
  }
  if (/timestamp is outside the allowed clock skew/u.test(text)) {
    return '对端时钟与本机偏差超过 300 秒：先对时（NTP），签名才可能通过'
  }
  if (/X-Guild-Key does not match the trusted public key/u.test(text)) {
    return '对端登记的本机公钥 fingerprint 与本机私钥不匹配：对端 profile 里的 publicKey 过期或写错了'
  }
  if (/Ed25519 signature did not verify/u.test(text)) {
    return '对端用登记的公钥验签失败：对端保存的不是本机这对密钥的公钥'
  }
  if (/nonce was already used/u.test(text)) {
    return 'nonce 重放被拒：检查中间层是否重放了请求'
  }
  if (/missing X-Guild-Node/u.test(text)) {
    return '本机 control.nodeId 为空：出站请求没带 X-Guild-Node'
  }
  return `对端拒绝：HTTP ${status} ${text}`
}

/**
 * Run every segment for one peer.
 * @param {{ peer: object, settings: object, control: object }} context
 * @returns {Promise<{ segments: object[], ok: boolean }>}
 */
async function diagnose({ peer, settings, control }) {
  const segments = []
  const push = (name, ok, detail, hint) => {
    segments.push({ name, ok, detail, ...(hint === undefined ? {} : { hint }) })
  }

  // ── config ────────────────────────────────────────────────────────────────
  const url = new URL(peer.url)
  const port = Number(url.port === '' ? (url.protocol === 'https:' ? 443 : 80) : url.port)
  const auth = control.auth ?? 'static'
  let peerKey
  try {
    peerKey = configuredPeerKey(peer)
  } catch (error) {
    push('config', false, `对端公钥无法解析：${String(error?.message ?? error)}`)
  }
  let identity
  if (auth === 'ed25519') {
    identity = localIdentity(control)
  }
  const configProblems = []
  if (auth !== 'ed25519') configProblems.push(`本机 control.auth=${auth}（对端若是 ed25519 会拒收；切换：control.auth: ed25519）`)
  if (identity?.error !== undefined) configProblems.push(identity.error)
  if (auth === 'ed25519' && peerKey === undefined) {
    configProblems.push(`peers[] (${peer.id}) 没有 publicKey/publicKeyFile：无法校验对端身份`)
  }
  if (configProblems.length > 0) {
    push('config', false, configProblems.join('；'))
  } else {
    push(
      'config',
      true,
      `auth=${auth} node=${control.nodeId}；本机私钥 ${identity.file} ${identity.mode === undefined ? '' : `mode=${identity.mode.toString(8)}`}；`
      + `对端公钥 ${peerKey?.fingerprint?.slice(0, 12) ?? '?'}…`,
    )
  }

  // ── dns ───────────────────────────────────────────────────────────────────
  const host = url.hostname.replace(/^\[|\]$/gu, '')
  let dnsOk = true
  try {
    const resolved = await dnsProbe(host)
    push(
      'dns',
      true,
      resolved.kind === 'literal'
        ? `${host} 是 IP 字面量，不依赖 DNS`
        : `${host} → ${resolved.addresses.join(', ')} (${resolved.ms}ms)`,
    )
  } catch (error) {
    dnsOk = false
    push('dns', false, String(error?.message ?? error), '检查主机名拼写、/etc/hosts 或内网 DNS；也可以用 IP 直连')
  }

  // ── tcp ───────────────────────────────────────────────────────────────────
  let tcpOk = false
  if (!dnsOk) {
    push('tcp', false, '跳过（DNS 失败）')
  } else {
    try {
      const ms = await tcpProbe(host, port)
      tcpOk = true
      push('tcp', true, `TCP ${host}:${port} 连通 (${ms}ms)`)
    } catch (error) {
      const code = error?.code ?? String(error?.message ?? error)
      push(
        'tcp',
        false,
        `TCP ${host}:${port} 失败：${code}`,
        code === 'ECONNREFUSED'
          ? '端口没人监听：对端 DSH 没起、control.listen 端口不对，或被防火墙拒绝'
          : '检查对端是否开机、防火墙入站规则、是否在同一 LAN/VPN',
      )
    }
  }

  // ── http ──────────────────────────────────────────────────────────────────
  const base = `${url.protocol}//${url.host}${(peer.path ?? '/guild-remote/v1').replace(/\/+$/u, '')}`
  const identityUrl = `${base}/identity`
  let peerFacts
  let peerDate
  if (!tcpOk) {
    push('http', false, '跳过（TCP 不通）')
  } else {
    try {
      const result = await request(identityUrl)
      peerDate = result.date
      if (result.status === 200 && result.body?.ok === true) {
        peerFacts = result.body
        push(
          'http',
          true,
          `GET ${identityUrl} → 200 (${result.ms}ms) node=${peerFacts.node?.id} auth=${peerFacts.auth}`
          + (peerFacts.publicKey === undefined ? '' : `，公钥 ${peerFacts.fingerprint?.slice(0, 12)}…`),
        )
      } else {
        push('http', false, `GET ${identityUrl} → HTTP ${result.status} ${result.text.slice(0, 160)}`)
      }
    } catch (error) {
      push('http', false, `GET ${identityUrl} 失败：${String(error?.message ?? error)}`, '对端可能只开了 GUI 端口但没挂 guild 路由')
    }
  }

  // ── clock ─────────────────────────────────────────────────────────────────
  if (peerDate === undefined) {
    push('clock', false, '跳过（拿不到对端 Date 头）')
  } else {
    const skew = Math.round(Date.parse(peerDate) / 1000 - Date.now() / 1000)
    const ok = Math.abs(skew) <= MAX_SKEW_SECONDS
    push(
      'clock',
      ok,
      `本机 vs 对端偏差 ${skew >= 0 ? '+' : ''}${skew}s（签名允许 ±${MAX_SKEW_SECONDS}s）`,
      ok ? undefined : '偏差超限：对时（NTP）后重试，否则签名一定会被拒',
    )
  }

  // ── keys ──────────────────────────────────────────────────────────────────
  if (auth !== 'ed25519') {
    push('keys', false, `本机不是 ed25519（auth=${auth}），无法做签名校验`)
  } else if (identity?.error !== undefined) {
    push('keys', false, identity.error)
  } else if (peerKey === undefined) {
    push('keys', false, `没有对端公钥：peers[] (${peer.id}) 增 publicKey/publicKeyFile`)
  } else if (peerFacts?.publicKey !== undefined) {
    let reported
    try {
      reported = parsePublicKey(peerFacts.publicKey)
    } catch (error) {
      reported = undefined
      push('keys', false, `对端 /identity 的公钥无法解析：${String(error?.message ?? error)}`)
    }
    if (reported !== undefined) {
      const match = reported.fingerprint === peerKey.fingerprint
      push(
        'keys',
        match,
        `本机 ${identity.fingerprint.slice(0, 12)}…；配置的对端公钥 ${peerKey.fingerprint.slice(0, 12)}…；`
        + `对端自报 ${reported.fingerprint.slice(0, 12)}… ${match ? '一致' : '不一致'}`,
        match ? undefined : '配置里保存的对端公钥不是对端当前私钥的公钥：重新取 node-key.pub 更新本机 peers[].publicKey',
      )
    }
  } else {
    push('keys', true, `本机 ${identity.fingerprint.slice(0, 12)}…；配置的对端公钥 ${peerKey.fingerprint.slice(0, 12)}…（对端未公开公钥，跳过比对）`)
  }

  // ── sign ──────────────────────────────────────────────────────────────────
  if (auth !== 'ed25519' || identity?.error !== undefined || identity === undefined) {
    push('sign', false, '跳过（本机没有可用的 Ed25519 私钥）')
  } else if (!tcpOk) {
    push('sign', false, '跳过（TCP 不通）')
  } else {
    const path = `${(peer.path ?? '/guild-remote/v1').replace(/\/+$/u, '')}/health`
    try {
      const headers = signRequest({
        nodeId: control.nodeId,
        privateKey: identity.privateKey,
        fingerprint: identity.fingerprint,
        method: 'GET',
        path,
      })
      const result = await request(`${url.protocol}//${url.host}${path}`, { headers })
      if (result.status === 200 && result.body?.ok === true) {
        push('sign', true, `签名 GET ${path} → 200（对端接受本机签名）`)
      } else {
        push('sign', false, `签名 GET ${path} → HTTP ${result.status}：${result.body?.error ?? result.text.slice(0, 160)}`, explainSignatureFailure(result.status, result.body))
      }
    } catch (error) {
      push('sign', false, `签名请求失败：${String(error?.message ?? error)}`)
    }
  }

  // ── pair ──────────────────────────────────────────────────────────────────
  const trusted = (control.trustedPeers ?? []).find(entry => entry.id === peer.id)
  const peerKnown = trusted !== undefined
    && (trusted.publicKey !== undefined || trusted.publicKeyFile !== undefined)
  push(
    'pair',
    peerKnown,
    peerKnown
      ? `本机 trust 表已登记 ${peer.id} 的公钥（入站可验签）；报告沿本机到对端的常驻事件流回来，不需要反向可达`
      : `本机 trust 表没有 ${peer.id} 的公钥：对端即使验签通过，本机也无法校验对端推送的报告`,
    peerKnown ? undefined : `control.peers 或 peers[] 里给 ${peer.id} 加 publicKey/publicKeyFile`,
  )

  const ok = segments.every(segment => segment.ok)
  return { segments, ok }
}

/** Human-readable output, one line per segment. */
function render(context, diagnosis) {
  const pad = name => name.padEnd(6, ' ')
  const lines = [
    `guild-doctor  ${new Date().toISOString()}  ${context.control.nodeId} → ${context.peer.id} (${context.peer.url})`,
  ]
  for (const segment of diagnosis.segments) {
    lines.push(`${segment.ok ? '✔' : '✖'} ${pad(segment.name)} ${segment.detail}`)
    if (segment.hint !== undefined) lines.push(`           ↳ 断在：${segment.hint}`)
  }
  lines.push(
    diagnosis.ok
      ? '结果: 通（可以 guild_list_workspaces / guild_publish_quest）'
      : `结果: 不通 — 第一个失败段是 ${diagnosis.segments.find(segment => !segment.ok)?.name ?? '?'}`,
  )
  return lines.join('\n')
}

const USAGE = `用法: node scripts/guild-doctor.mjs [peer] [--json] [--config <file>] [--url <url>]

  peer             peers[] 里的 id 或显示名；省略时取第一个
  --json           输出机器可读 JSON（适合塞进监控/CI）
  --config <file>  profile patch 文件；默认 $DSH_PROFILE_DIR/cordis.patch.yml
  --url <url>      临时覆盖 peer.url，用来试另一个地址/端口而不用改 profile
  --help           打印本说明`

/** Minimal flag parser: one positional peer id plus long options. */
function parseArgs(argv) {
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

async function main() {
  let options
  try {
    options = parseArgs(process.argv.slice(2))
  } catch (error) {
    console.error(`guild-doctor: ${String(error?.message ?? error)}\n\n${USAGE}`)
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
    console.error(`guild-doctor: 读取 ${configFile} 失败：${String(error?.message ?? error)}`)
    process.exit(1)
  }
  if (settings.peersErrors.length > 0) {
    console.error(`guild-doctor: peers 配置有误：\n- ${settings.peersErrors.join('\n- ')}`)
    process.exit(1)
  }
  if (settings.controlErrors.length > 0) {
    console.error(`guild-doctor: control 配置有误：\n- ${settings.controlErrors.join('\n- ')}`)
    process.exit(1)
  }
  const peer = wanted === undefined
    ? settings.peers[0]
    : settings.peers.find(entry => entry.id === wanted || entry.name === wanted)
  if (peer === undefined) {
    console.error(`guild-doctor: peers 里没有 "${wanted ?? ''}"${settings.peers.length === 0 ? '（peers 为空）' : `；可选：${settings.peers.map(entry => entry.id).join(', ')}`}`)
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

  const diagnosis = await diagnose({ peer: target, settings, control: settings.control })
  console.log(options.json
    ? JSON.stringify({
        at: new Date().toISOString(),
        config: configFile,
        node: { id: settings.control.nodeId, auth: settings.control.auth },
        peer: { id: target.id, name: target.name, url: target.url },
        ok: diagnosis.ok,
        segments: diagnosis.segments,
      }, null, 2)
    : render({ peer: target, control: settings.control }, diagnosis))
  process.exit(diagnosis.ok ? 0 : 2)
}

main().catch(error => {
  console.error(`guild-doctor: ${String(error?.stack ?? error)}`)
  process.exit(1)
})
