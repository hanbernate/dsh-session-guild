/**
 * Row configuration for dsh-session-guild.
 *
 * The plugin declares no Cordis `Config` schema, so every value is normalized
 * here. Commission and report lengths have no plugin-side cap; the model decides how
 * long they need to be.
 *
 * The row has four sections, each with one job:
 * - `auth` is this node's asymmetric signature algorithm (an identity choice,
 *   so it sits at the top level, next to neither transport).
 * - `remote` is the direct plugin↔plugin table: `url` to call a peer, and/or
 *   the peer's `publicKey` to trust it inbound. An entry may carry only one of
 *   the two (one-way publisher, or inbound-only trust).
 * - `guildServer` is the guild-server table: `url` only. A Guild Server never
 *   calls this node back, so it takes no public key and no `server` flag —
 *   which table an entry lives in decides which routes are used.
 * - `receiver` is the authenticated inbound route: this node's own identity,
 *   listener, exposure list and local file limits. Its trust table is derived
 *   from `remote` entries that carry a public key; it has no peer list of its
 *   own, and no `allowedPermissions` ceiling (acceptance is the receiving
 *   session's judgment, see the `guild-receive` skill).
 * @module dsh-session-guild/lib/runtime/config
 */

import { createHash } from 'node:crypto'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { isIP } from 'node:net'
import { arch, cpus, hostname, machine, networkInterfaces, platform, totalmem } from 'node:os'
import { dirname, join } from 'node:path'
import { files } from '../shared/files.js'
import { endpoints } from '../p2p/endpoints.js'
import { keys } from '../shared/keys.js'
import { protocol } from '../shared/protocol.js'
import { common } from '../shared/common.js'

/** @typedef {import('../../types/domain.js').NormalizedConfig} NormalizedConfig */
/** @typedef {import('../../types/domain.js').NormalizedTarget} NormalizedTarget */
/** @typedef {import('../../types/domain.js').ReceiverSettings} ReceiverSettings */
/** @typedef {import('../../types/domain.js').AllowedWorkspace} AllowedWorkspace */

/**
 * Optional TLS material for the dedicated listener.
 * @typedef {{ certFile: string, keyFile: string }} ListenTls
 */

/**
 * Normalized dedicated listener shape.
 * @typedef {{ host?: string, port: number, tls?: ListenTls }} ReceiverListen
 */

/**
 * Whether a value is a non-null object usable as a record boundary.
 * @param {unknown} value - candidate value.
 * @returns {value is Record<string, unknown>} whether property access is safe.
 */
function isRecord(value) {
  return value !== null && typeof value === 'object'
}

/**
 * Asymmetric algorithms this node may sign with: exactly the signature
 * algorithms `node:crypto` recommends for new applications (Ed25519 first,
 * RSA as the interoperable fallback). The list is deliberately short — an
 * algorithm Node later deprecates must not be something a deployment relies
 * on, so new values are added only when Node itself still recommends them.
 */
const AUTH_ALGORITHMS = Object.freeze(['ed25519', 'rsa'])

/**
 * @type {Readonly<{
 *   defaultPermissionPreset: string,
 *   titleMaxBytes: number,
 *   reportDelivery: 'auto',
 *   requireApproval: boolean,
 *   approveAppend: boolean,
 *   auth: 'ed25519' | 'rsa' | null,
 *   remote: readonly NormalizedTarget[],
 *   pollIntervalMs: number,
 *   guildServer: readonly NormalizedTarget[],
 *   receiver: ReceiverSettings,
 * }>}
 */
const DEFAULTS = Object.freeze({
  /**
   * Preset key for the commission session. Read-only by default: the agent confirms
   * the design first and the user escalates it from that session. Set `null`
   * explicitly to inherit the caller's permission instead. A remote peer never
   * inherits the publisher's permission preset: an omitted `sandboxPermission` uses the
   * peer's own default, and `null` on the peer falls back to read-only.
   */
  defaultPermissionPreset: 'read-only',
  /**
   * UTF-8 byte budget for the agent Session title. DSH enforces its own
   * `session-title` `maxTitleBytes` (80 in the shipped profile) on anything it
   * accepts; fitting here first lets the commission title survive instead of the
   * attribution tail being cut mid-character. Keep it at or below the
   * deployment's own limit.
   */
  titleMaxBytes: 80,
  /**
   * How a agent's report reaches the client session.
   * - `auto` (default): a background job carries the report when the host
   *   exposes `jobs`; otherwise the legacy prompt delivery is used.
   * - `job`: always use the background job; publishing fails when the host
   *   cannot register one (a remote commission degrades to collect-only instead of
   *   failing, because the peer already accepted it).
   * - `prompt`: legacy behaviour — the report is admitted as a user message
   *   through `sessionController.prompt`, which opens a turn on the client.
   * Remote commissions always report through the push/reconcile path; the job is
   * only the client-side notification carrier.
   */
  reportDelivery: 'auto',
  /** Ask the user before creating the commission session. */
  requireApproval: false,
  /** Ask the user before every append message. */
  approveAppend: false,
  /**
   * This node's signature algorithm. `null` means an invalid configured value:
   * remote features stay off instead of silently downgrading the credential.
   */
  auth: 'ed25519',
  /** Direct plugin↔plugin implementations and inbound trust (see module doc). */
  remote: Object.freeze([]),
  /**
   * Poll interval for direct p2p status reconciliation. Guild Server links use
   * SSE instead. A remote[] entry may override it with `pollIntervalMs`.
   */
  pollIntervalMs: 60 * 1000,
  /** Guild-server implementations: `url` only, never called back. */
  guildServer: Object.freeze([]),
  /** Receiver-side inbound route. Disabled unless a trusted peer public key exists. */
  receiver: Object.freeze({ enabled: false }),
})

/** Default dedicated listener port: the DSH web default. */
const DEFAULT_CONTROL_PORT = 3080

/** Per-implementation network defaults, shared by `remote` and `guildServer` entries. */
const TARGET_DEFAULTS = Object.freeze({
  timeoutMs: 15000,
  connectTimeoutMs: 10000,
  idleTimeoutMs: 60000,
  reconnectMinMs: 1000,
  reconnectMaxMs: 30000,
  autoConnect: true,
  insecure: false,
})

/**
 * Merge raw row config over the defaults and validate every value.
 *
 * Removed legacy keys (`peers`, `control`) are ignored and never survive into
 * the normalized object.
 * @param {Record<string, unknown> | undefined} raw - Config from the profile patch.
 * @returns {NormalizedConfig} normalized settings plus one error list per section.
 */
function normalizeConfig(raw) {
  const source = raw ?? {}
  /** @type {string[]} */
  const configErrors = []
  /** @type {Record<string, unknown>} */
  const merged = { ...DEFAULTS, ...source }
  delete merged.peers
  delete merged.control
  const auth = normalizeAuth(merged.auth, configErrors)
  /** @type {string[]} */
  const remoteErrors = []
  const remote = normalizeRemote(merged.remote, remoteErrors)
  /** @type {string[]} */
  const guildServerErrors = []
  const guildServer = normalizeGuildServer(merged.guildServer, guildServerErrors)
  // Ids are workspace-ref prefixes (`nodeId/workspaceId`), so they must be
  // unique across both tables, not only within one of them.
  /** @type {Map<string, string>} */
  const seen = new Map()
  for (const [table, entries] of /** @type {Array<[string, NormalizedTarget[]]>} */ ([
    ['remote', remote],
    ['guildServer', guildServer],
  ])) {
    for (const entry of entries) {
      const owner = seen.get(entry.id)
      if (owner === undefined) {
        seen.set(entry.id, table)
        continue
      }
      const message = `${table}[] 重复使用了 id "${entry.id}"，该 id 已被 ${owner}[] 使用`
      configErrors.push(message)
      ;(table === 'remote' ? remoteErrors : guildServerErrors).push(message)
    }
  }
  const receiverResult = normalizeReceiver(merged.receiver, remote, guildServer, auth)
  return {
    ...merged,
    titleMaxBytes: common.positiveInteger(merged.titleMaxBytes, DEFAULTS.titleMaxBytes),
    reportDelivery: deliveryMode(merged.reportDelivery),
    pollIntervalMs: common.positiveInteger(merged.pollIntervalMs, DEFAULTS.pollIntervalMs),
    auth,
    configErrors,
    remote,
    remoteErrors,
    guildServer,
    guildServerErrors,
    receiver: receiverResult.value,
    receiverErrors: receiverResult.errors,
  }
}

/**
 * Accept only the documented algorithms; anything else disables remote
 * features (`auth: null`) with an error instead of falling back quietly.
 * @param {unknown} value - configured algorithm.
 * @param {string[]} errors - collected configuration problems.
 * @returns {'ed25519'|'rsa'|null} the algorithm, or null when unusable.
 */
function normalizeAuth(value, errors) {
  if (value === undefined) return DEFAULTS.auth
  if (isAuthAlgorithm(value)) return value
  errors.push(
    `auth "${String(value)}" 不受支持；请使用以下算法之一：${AUTH_ALGORITHMS.join(', ')}`
    + '（node:crypto 仍推荐使用的签名算法）',
  )
  return null
}

/**
 * Whether a raw value names a supported signature algorithm.
 * @param {unknown} value - candidate value.
 * @returns {value is 'ed25519' | 'rsa'} whether the value is a documented algorithm.
 */
function isAuthAlgorithm(value) {
  return typeof value === 'string' && AUTH_ALGORITHMS.includes(value)
}

/**
 * Accept only the three documented delivery modes; anything else is `auto`.
 * @param {unknown} value - configured delivery mode.
 * @returns {'auto' | 'job' | 'prompt'} the normalized mode.
 */
function deliveryMode(value) {
  return value === 'job' || value === 'prompt' ? value : DEFAULTS.reportDelivery
}

/**
 * The Ed25519/RSA public key fields of one entry, when present.
 * @param {Record<string, unknown>} entry - raw entry.
 * @returns {{ publicKey?: string, publicKeyFile?: string }} trimmed key fields.
 */
function optionalIdentityFields(entry) {
  const publicKey = typeof entry.publicKey === 'string' ? entry.publicKey.trim() : ''
  const publicKeyFile = typeof entry.publicKeyFile === 'string' ? entry.publicKeyFile.trim() : ''
  return {
    ...(publicKey === '' ? {} : { publicKey }),
    ...(publicKeyFile === '' ? {} : { publicKeyFile }),
  }
}

/**
 * Shared normalization for one network target: id, name, url, optional key
 * material and the transport tuning knobs.
 *
 * Returns `undefined` and pushes an error when the entry cannot be used at
 * all; a valid entry is always an object with `kind`.
 * @param {unknown} entry - raw entry.
 * @param {string} label - `remote[i]` or `guildServer[i]` for messages.
 * @param {'direct'|'server'} kind - which table the entry came from.
 * @param {string[]} errors - collected configuration problems.
 * @returns {NormalizedTarget | undefined} the normalized entry.
 */
function normalizeTarget(entry, label, kind, errors) {
  if (!isRecord(entry)) {
    errors.push(`${label} 不是对象`)
    return undefined
  }
  const id = typeof entry.id === 'string' ? entry.id.trim() : ''
  if (!common.isIdentifier(id)) {
    errors.push(`${label} 的 id "${String(entry.id ?? '')}" 无效（只能使用字母、数字、"."、"_"、"-"）`)
    return undefined
  }
  if (entry.token !== undefined) {
    errors.push(`${label} (${id}) 设置了 token；静态令牌认证已移除。请改用 publicKey，或对 guild-server 实现省略该字段。`)
  }
  if (entry.server !== undefined) {
    errors.push(
      `${label} (${id}) 设置了 server 标志；该标志已移除 —— 请把该条目移到 guildServer[]`
      + '（或去掉该标志以保留在 remote[]）：条目所在的表决定使用哪些路由',
    )
    return undefined
  }
  let url
  const rawUrl = typeof entry.url === 'string' ? entry.url.trim() : ''
  if (rawUrl !== '') {
    try {
      url = new URL(rawUrl)
    } catch {
      errors.push(`${label} (${id}) 的 url 无效`)
      return undefined
    }
    if (url.protocol !== 'http:' && url.protocol !== 'https:') {
      errors.push(`${label} (${id}) 必须使用 http:// 或 https://`)
      return undefined
    }
  }
  const identity = optionalIdentityFields(entry)
  const hasIdentity = identity.publicKey !== undefined || identity.publicKeyFile !== undefined
  const insecure = entry.insecure === true
  if (insecure) {
    errors.push(`${label} (${id}) 设置了 insecure: true；该实现将禁用 TLS 校验`)
  }
  const defaultPath = kind === 'server'
    ? protocol.DEFAULT_GUILD_SERVER_PATH
    : protocol.DEFAULT_CONTROL_PATH
  const basePath = protocol.normalizeRoutePath(entry.path, defaultPath)
  const paths = kind === 'direct'
    ? endpoints.normalizePaths(entry.paths, basePath, errors, `${label} (${id}) paths`)
    : undefined
  const pollIntervalMs = kind === 'direct'
    ? common.positiveInteger(entry.pollIntervalMs, undefined)
    : undefined
  return {
    kind,
    id,
    name: typeof entry.name === 'string' && entry.name.trim() !== '' ? entry.name.trim() : id,
    ...(url === undefined
      ? {}
      : { url: `${url.protocol}//${url.host}${url.pathname.replace(/\/+$/u, '')}` }),
    ...identity,
    path: basePath,
    ...(paths === undefined ? {} : { paths }),
    ...(pollIntervalMs === undefined ? {} : { pollIntervalMs }),
    timeoutMs: common.positiveInteger(entry.timeoutMs, TARGET_DEFAULTS.timeoutMs),
    connectTimeoutMs: common.positiveInteger(entry.connectTimeoutMs, TARGET_DEFAULTS.connectTimeoutMs),
    idleTimeoutMs: common.positiveInteger(entry.idleTimeoutMs, TARGET_DEFAULTS.idleTimeoutMs),
    reconnectMinMs: common.positiveInteger(entry.reconnectMinMs, TARGET_DEFAULTS.reconnectMinMs),
    reconnectMaxMs: common.positiveInteger(entry.reconnectMaxMs, TARGET_DEFAULTS.reconnectMaxMs),
    autoConnect: entry.autoConnect !== false,
    insecure,
    ...(typeof entry.caFile === 'string' && entry.caFile.trim() !== '' ? { caFile: entry.caFile.trim() } : {}),
  }
}

/**
 * Normalize the direct-target table. A valid entry calls out (`url`) and/or
 * trusts an inbound caller (`publicKey`); an entry with neither is dropped —
 * it could do nothing.
 * @param {unknown} raw - configured `remote` entries.
 * @param {string[]} errors - collected configuration problems.
 * @returns {NormalizedTarget[]} normalized entries.
 */
function normalizeRemote(raw, errors) {
  if (raw === undefined || raw === null) return []
  if (!Array.isArray(raw)) {
    errors.push('remote 必须是数组')
    return []
  }
  /** @type {NormalizedTarget[]} */
  const items = []
  const seen = new Set()
  for (const [index, entry] of raw.entries()) {
    const item = normalizeTarget(entry, `remote[${index}]`, 'direct', errors)
    if (item === undefined) continue
    if (seen.has(item.id)) {
      errors.push(`remote[${index}] 重复了 id "${item.id}"`)
      continue
    }
    const hasUrl = item.url !== undefined
    const hasKey = item.publicKey !== undefined || item.publicKeyFile !== undefined
    if (!hasUrl && !hasKey) {
      errors.push(`remote[${index}] (${item.id}) 需要 url（用于调用节点）或 publicKey（用于信任其入站请求）`)
      continue
    }
    seen.add(item.id)
    items.push(item)
  }
  return items
}

/**
 * Normalize the guild-server table. A Guild Server is only ever called by this
 * node, so `url` is mandatory and key material is rejected rather than
 * ignored: trusting an inbound identity that can never arrive hides a
 * misunderstanding of the topology.
 * @param {unknown} raw - configured `guildServer` entries.
 * @param {string[]} errors - collected configuration problems.
 * @returns {NormalizedTarget[]} normalized entries.
 */
function normalizeGuildServer(raw, errors) {
  if (raw === undefined || raw === null) return []
  if (!Array.isArray(raw)) {
    errors.push('guildServer 必须是数组')
    return []
  }
  /** @type {NormalizedTarget[]} */
  const items = []
  const seen = new Set()
  for (const [index, entry] of raw.entries()) {
    const item = normalizeTarget(entry, `guildServer[${index}]`, 'server', errors)
    if (item === undefined) continue
    if (item.publicKey !== undefined || item.publicKeyFile !== undefined) {
      errors.push(
        `guildServer[${index}] (${item.id}) 设置了 publicKey/publicKeyFile；Guild Server 不会回调`
        + '本节点，因此不需要受信任身份 —— 请把直连节点放到 remote[]',
      )
      continue
    }
    if (item.url === undefined) {
      errors.push(`guildServer[${index}] (${item.id}) 需要 url`)
      continue
    }
    if (seen.has(item.id)) {
      errors.push(`guildServer[${index}] 重复了 id "${item.id}"`)
      continue
    }
    seen.add(item.id)
    items.push(item)
  }
  return items
}

/**
 * Normalize `receiver.allowedWorkspaces`: each entry may be a workspace id
 * string or `{ id, description }`. Returns objects so descriptions travel with
 * the exposure list.
 * @param {unknown} raw
 * @param {string[]} errors
 * @returns {AllowedWorkspace[]}
 */
function normalizeAllowedWorkspaces(raw, errors) {
  if (raw === undefined || raw === null) return []
  if (!Array.isArray(raw)) {
    errors.push('receiver.allowedWorkspaces 必须是数组（workspace id 或 { id, description }）')
    return []
  }
  /** @type {AllowedWorkspace[]} */
  const allowed = []
  const seen = new Set()
  for (const entry of raw) {
    let id
    let description = ''
    let descriptionUpdatedAt
    if (typeof entry === 'string') {
      id = entry.trim()
    } else if (entry !== null && typeof entry === 'object' && !Array.isArray(entry)) {
      id = typeof entry.id === 'string' ? entry.id.trim() : ''
      if (entry.description !== undefined) {
        if (typeof entry.description !== 'string') {
          errors.push(`receiver.allowedWorkspaces 条目 ${JSON.stringify(entry.id ?? '')} 的 description 必须是字符串`)
          continue
        }
        description = entry.description.trim()
      }
      if (entry.descriptionUpdatedAt !== undefined) {
        if (typeof entry.descriptionUpdatedAt !== 'string') {
          errors.push(`receiver.allowedWorkspaces 条目 ${JSON.stringify(entry.id ?? '')} 的 descriptionUpdatedAt 必须是 UTC ISO-8601 时间戳字符串`)
          continue
        }
        const updatedAt = entry.descriptionUpdatedAt.trim()
        if (updatedAt !== '') {
          if (!protocol.isUtcTimestamp(updatedAt)) {
            errors.push(
              `receiver.allowedWorkspaces 条目 ${JSON.stringify(entry.id ?? '')} 的 descriptionUpdatedAt`
              + ` 必须是 UTC ISO-8601 时间戳（收到 ${JSON.stringify(entry.descriptionUpdatedAt)}）`,
            )
            continue
          }
          descriptionUpdatedAt = updatedAt
        }
      }
    } else {
      errors.push('receiver.allowedWorkspaces 的每项必须是 workspace id 字符串或 { id, description }')
      continue
    }
    if (id === '') {
      errors.push('receiver.allowedWorkspaces 的条目缺少 id')
      continue
    }
    if (seen.has(id)) {
      errors.push(`receiver.allowedWorkspaces 重复了 workspace id "${id}"`)
      continue
    }
    seen.add(id)
    allowed.push({
      id,
      description,
      ...(descriptionUpdatedAt === undefined ? {} : { descriptionUpdatedAt }),
    })
  }
  return allowed
}

/**
 * Normalize the receiver-side inbound route.
 *
 * The trust table is the identity-bearing half of `remote`: every `remote`
 * entry with a public key is a peer whose signed requests this node accepts.
 * There is no separate peer list here, and no `allowedPermissions` — the
 * receiving session judges each commission against the `guild-receive` skill.
 * @param {unknown} raw - configured `receiver` section.
 * @param {NormalizedTarget[]} remote - normalized direct implementations (trust source).
 * @param {NormalizedTarget[]} guildServer - normalized guild-server implementations (downlink source).
 * @param {'ed25519'|'rsa'|null} auth - this node's signature algorithm.
 * @returns {{ value: ReceiverSettings, errors: string[] }} receiver settings and problems.
 */
function normalizeReceiver(raw, remote, guildServer, auth) {
  /** @type {string[]} */
  const receiverErrors = []
  const source = isRecord(raw) ? raw : {}
  if (source.auth !== undefined) {
    receiverErrors.push('receiver.auth 已移除；签名算法使用顶层 auth')
  }
  if (source.allowedPermissions !== undefined) {
    receiverErrors.push(
      'receiver.allowedPermissions 已移除；本节点不声明权限上限 —— '
      + '由 commissionSession 按每个委托自行判断（guild-receive skill）',
    )
  }
  const enabled = source.enabled === true
  const trustedNodes = remote
    .filter(entry => entry.publicKey !== undefined || entry.publicKeyFile !== undefined)
    .map(entry => ({
      id: entry.id,
      name: entry.name,
      ...(entry.publicKey === undefined ? {} : { publicKey: entry.publicKey }),
      ...(entry.publicKeyFile === undefined ? {} : { publicKeyFile: entry.publicKeyFile }),
    }))
  const nodeId = sanitizeNodeId(source.nodeId)
  const nodeName = typeof source.nodeName === 'string' && source.nodeName.trim() !== ''
    ? source.nodeName.trim()
    : serverName() ?? nodeId
  // Free-form node display text in publish client/guild blocks and directory
  // node refs. Workspace descriptions come from receiver.allowedWorkspaces
  // entries and are exposed only through the workspaces query.
  const description = typeof source.description === 'string' && source.description.trim() !== ''
    ? source.description.trim()
    : nodeName
  const privateKeyFile = typeof source.privateKeyFile === 'string' && source.privateKeyFile.trim() !== ''
    ? source.privateKeyFile.trim()
    : keys.defaultKeyFile()

  // A direct inbound route needs a trust table; a node that only receives
  // guild-server pushes does not, because the Guild Server authenticates the outbound
  // event link with this node's own key and never calls back.
  const hasServer = Array.isArray(guildServer) && guildServer.length > 0
  if (enabled && trustedNodes.length === 0 && !hasServer) {
    receiverErrors.push(
      'receiver.enabled 要求至少一个带 publicKey/publicKeyFile 的 remote[] 条目（信任表），'
      + '或一个 guildServer[] 实现（通过出站事件链路推送 commission.assigned 的 Guild Server）',
    )
  }
  if (enabled && auth === null) {
    receiverErrors.push('由于顶层 auth 不是受支持的算法，receiver 保持禁用')
  }
  // The local private key is loaded at runtime; an unreadable/malformed key
  // disables the receiver route then instead of silently weakening auth.

  const listen = normalizeListen(source.listen, receiverErrors)
  // `allowedWorkspaces` is the exposure list: which workspaces a peer may
  // discover (id/title/description, never paths). It is not an acceptance rule and does
  // not reject a publish request; who may publish to what is written in the
  // `guild-receive` skill.
  const allowedWorkspaces = normalizeAllowedWorkspaces(source.allowedWorkspaces, receiverErrors)
  const maxBodyBytes = common.positiveInteger(source.maxBodyBytes, 1024 * 1024)
  const maxArtifacts = common.positiveInteger(source.maxArtifacts, 50)
  const ledgerTtlMs = common.positiveInteger(source.ledgerTtlMs, 7 * 24 * 60 * 60 * 1000)
  // File limits are local policy: the sender pre-checks its own receiver values
  // before uploading, and the receiver re-checks the same request against its
  // own values.
  const maxFileBytes = common.positiveInteger(source.maxFileBytes, files.FILE_LIMITS.maxFileBytes)
  const maxFilesPerSet = common.positiveInteger(source.maxFilesPerSet, files.FILE_LIMITS.maxFilesPerSet)
  const maxFileSetBytes = common.positiveInteger(source.maxFileSetBytes, files.FILE_LIMITS.maxFileSetBytes)
  const fileTimeoutMs = common.positiveInteger(source.fileTimeoutMs, 5 * 60 * 1000)
  // Direct-p2p blob files are durable and keyed by commission, so the quota is
  // per commission and there is no plugin-side time-based expiry.
  const maxBlobBytesPerCommission = common.positiveInteger(
    source.maxBlobBytesPerCommission,
    2 * 1024 * 1024 * 1024,
  )
  const maxBlobBytesTotal = common.positiveInteger(
    source.maxBlobBytesTotal,
    8 * 1024 * 1024 * 1024,
  )
  const acceptFiles = source.acceptFiles !== false
  if (maxFileSetBytes < maxFileBytes) {
    receiverErrors.push('receiver.maxFileSetBytes 必须不小于 receiver.maxFileBytes')
  }
  if (maxFilesPerSet > 100) {
    receiverErrors.push('receiver.maxFilesPerSet 不得超过 100')
  }
  const blobDir = typeof source.blobDir === 'string' && source.blobDir.trim() !== ''
    ? source.blobDir.trim()
    : undefined
  // Temporary downloads/staging follow the system temp dir by default; a
  // deployment may point transfers at a dedicated directory that an external
  // cleanup policy owns.
  const tempDir = typeof source.tempDir === 'string' && source.tempDir.trim() !== ''
    ? source.tempDir.trim()
    : undefined
  const active = enabled && auth !== null && (trustedNodes.length > 0 || hasServer)
  const p2pPath = protocol.normalizeRoutePath(source.path, protocol.DEFAULT_CONTROL_PATH)
  const p2pPaths = endpoints.normalizePaths(source.paths, p2pPath, receiverErrors, 'receiver.paths')

  return {
    value: {
      enabled: active,
      trustedNodes,
      nodeId,
      nodeName,
      description,
      privateKeyFile,
      path: p2pPath,
      paths: p2pPaths,
      ...(listen === undefined ? {} : { listen }),
      allowedWorkspaces,
      maxBodyBytes: Math.max(1024, maxBodyBytes),
      maxArtifacts,
      maxFileBytes,
      maxFilesPerSet,
      maxFileSetBytes,
      fileTimeoutMs,
      maxBlobBytesPerCommission,
      maxBlobBytesTotal,
      acceptFiles,
      ...(blobDir === undefined ? {} : { blobDir }),
      ...(tempDir === undefined ? {} : { tempDir }),
      ledgerTtlMs,
      ...(typeof source.ledgerFile === 'string' && source.ledgerFile.trim() !== ''
        ? { ledgerFile: source.ledgerFile.trim() }
        : {}),
    },
    errors: receiverErrors,
  }
}

/**
 * Validate the optional dedicated listener. A configured listener makes the
 * plugin open its own HTTP(S) port instead of reusing `ctx.webServer`; that is
 * what lets a desktop host (whose own web server is loopback-only) accept
 * remote peers.
 * @param {unknown} raw - configured listener.
 * @param {string[]} errors - collected configuration problems.
 * @returns {ReceiverListen | undefined} normalized listener, when configured.
 */
function normalizeListen(raw, errors) {
  if (raw === undefined || raw === null || raw === false) return undefined
  if (raw === true) return { port: DEFAULT_CONTROL_PORT }
  if (!isRecord(raw)) {
    errors.push('receiver.listen 必须是 true 或对象')
    return undefined
  }
  const host = typeof raw.host === 'string' ? raw.host.trim() : ''
  if (host !== '') {
    if (isIP(host) === 0) {
      errors.push('receiver.listen.host 必须是具体的 IPv4 或 IPv6 地址字面量')
      return undefined
    }
    if (host === '0.0.0.0' || host === '::') {
      errors.push('receiver.listen.host 必须指定单个网卡地址，不能使用通配地址')
      return undefined
    }
  }
  // Omitting the port uses the DSH web default (3080); omitting the host lets
  // the runtime pick the first non-loopback IPv4 interface.
  const port = raw.port === undefined
    ? DEFAULT_CONTROL_PORT
    : typeof raw.port === 'number' && Number.isSafeInteger(raw.port) && raw.port >= 1 && raw.port <= 65535
      ? raw.port
      : undefined
  if (port === undefined) {
    errors.push('receiver.listen.port 必须是 1 到 65535 之间的整数')
    return undefined
  }
  const tls = normalizeListenTls(raw.tls, errors)
  return { ...(host === '' ? {} : { host }), port, ...(tls === undefined ? {} : { tls }) }
}

/**
 * Optional TLS material for the dedicated listener.
 * @param {unknown} raw - configured TLS material.
 * @param {string[]} errors - collected configuration problems.
 * @returns {ListenTls | undefined} normalized TLS material.
 */
function normalizeListenTls(raw, errors) {
  if (raw === undefined || raw === null) return undefined
  if (!isRecord(raw)) {
    errors.push('receiver.listen.tls 必须是对象')
    return undefined
  }
  const certFile = typeof raw.certFile === 'string' ? raw.certFile.trim() : ''
  const keyFile = typeof raw.keyFile === 'string' ? raw.keyFile.trim() : ''
  if (certFile === '' || keyFile === '') {
    errors.push('receiver.listen.tls 必须同时提供 certFile 和 keyFile')
    return undefined
  }
  return { certFile, keyFile }
}

/**
 * The machine's server name, used as the default node display name.
 * @returns {string | undefined} the OS hostname, or undefined when unavailable.
 */
function serverName() {
  const name = hostname().trim()
  return name === '' ? undefined : name
}

/**
 * File that keeps the generated default node id across plugin restarts.
 * @returns {string}
 */
function defaultNodeIdFile() {
  return join(common.harnessHome(), 'session-guild', 'node-id')
}

/**
 * Local hardware facts mixed into a generated node id. Only a hash leaves the
 * machine, and the timestamp makes equal hardware (for example cloned VMs)
 * produce different ids.
 * @returns {string} stable JSON fingerprint of this machine's hardware.
 */
function hardwareFingerprint() {
  /** @type {Set<string>} */
  const macs = new Set()
  for (const addresses of Object.values(networkInterfaces())) {
    for (const address of addresses ?? []) {
      if (address.internal === true || typeof address.mac !== 'string') continue
      const mac = address.mac.toLowerCase()
      if (mac !== '' && mac !== '00:00:00:00:00:00') macs.add(mac)
    }
  }
  const processors = cpus()
  return JSON.stringify({
    machine: machine(),
    platform: platform(),
    arch: arch(),
    cpuModel: processors[0]?.model ?? '',
    cpuCount: processors.length,
    totalMemory: totalmem(),
    macs: [...macs].sort(),
  })
}

/**
 * Generate a fresh node id from local hardware info and a timestamp.
 * @param {number} [timestamp] - generation time in milliseconds since the epoch.
 * @returns {string} 64 lowercase hex characters (SHA-256).
 */
function generateNodeId(timestamp = Date.now()) {
  return createHash('sha256')
    .update(JSON.stringify({ hardware: hardwareFingerprint(), timestamp }))
    .digest('hex')
}

/**
 * Read a persisted node id. A missing file is not an error; an unreadable or
 * malformed one is, so a damaged identity is not silently replaced.
 * @param {string} file - node-id file.
 * @returns {string | undefined} stored id, or undefined when the file is absent.
 */
function readNodeIdFile(file) {
  let text
  try {
    text = readFileSync(file, 'utf8').trim()
  } catch (error) {
    if (error?.code === 'ENOENT') return undefined
    throw new Error(`session-guild: 无法读取节点 id ${file}：${String(error)}`)
  }
  if (!common.isIdentifier(text)) {
    throw new Error(`session-guild: 节点 id 文件 ${file} 内容不是合法标识符；删除该文件可重新生成`)
  }
  return text
}

/** @type {Map<string, string>} */
const generatedNodeIds = new Map()

/**
 * Read the persisted node id, or generate one for this process when no file
 * exists yet. The timestamp is fixed for this process so repeated
 * normalization in one run sees one identity.
 * @returns {string} stored or process-local node id.
 */
function defaultNodeId() {
  const file = defaultNodeIdFile()
  try {
    const stored = readNodeIdFile(file)
    if (stored !== undefined) return stored
  } catch {
    // normalizeConfig has no logger/section for identity-file errors;
    // prepareNodeIdentity reports them when a remote feature needs the id.
  }
  let generated = generatedNodeIds.get(file)
  if (generated === undefined) {
    generated = generateNodeId()
    generatedNodeIds.set(file, generated)
  }
  return generated
}

/**
 * Normalize a node id: keep letters, digits, dot, underscore, and dash.
 * @param {unknown} value - configured id.
 * @returns {string} a safe id, never empty.
 */
function sanitizeNodeId(value) {
  const raw = typeof value === 'string' && value.trim() !== '' ? value.trim() : defaultNodeId()
  const cleaned = raw.replace(/[^A-Za-z0-9._-]+/gu, '-').replace(/^-+|-+$/gu, '').slice(0, 64)
  return cleaned === '' ? 'dsh-node' : cleaned
}

/**
 * Persist a generated default node id before normalization when remote
 * features are configured. Explicit `receiver.nodeId` values are never
 * replaced, and local-only profiles do not create an identity file.
 * @param {Record<string, unknown> | undefined} raw - raw row config.
 * @param {{ info?: (message: string) => void, warn?: (message: string) => void }} [logger] - logger.
 * @returns {Record<string, unknown>} config with a resolved node id, when needed.
 */
function prepareNodeIdentity(raw, logger) {
  const source = isRecord(raw) ? raw : {}
  const receiver = isRecord(source.receiver) ? source.receiver : {}
  if (typeof receiver.nodeId === 'string' && receiver.nodeId.trim() !== '') return source
  const hasRemote = Array.isArray(source.remote) && source.remote.length > 0
  const hasServer = Array.isArray(source.guildServer) && source.guildServer.length > 0
  if (receiver.enabled !== true && !hasRemote && !hasServer) return source

  const file = defaultNodeIdFile()
  let nodeId
  try {
    nodeId = readNodeIdFile(file)
    if (nodeId === undefined) {
      nodeId = defaultNodeId()
      mkdirSync(dirname(file), { recursive: true, mode: 0o700 })
      try {
        writeFileSync(file, `${nodeId}\n`, { mode: 0o600, flag: 'wx' })
        logger?.info?.(`session-guild: 已生成默认节点 id ${nodeId}（保存在 ${file}）`)
      } catch (error) {
        if (error?.code !== 'EEXIST') throw error
        nodeId = readNodeIdFile(file) ?? nodeId
      }
    }
  } catch (error) {
    logger?.warn?.(
      `session-guild: 无法读取或保存默认节点 id ${file}：${common.errorText(error)}；本次使用临时节点 id`,
    )
    return source
  }
  return { ...source, receiver: { ...receiver, nodeId } }
}

export const config = Object.freeze({
  AUTH_ALGORITHMS,
  DEFAULTS,
  DEFAULT_CONTROL_PORT,
  normalizeConfig,
  prepareNodeIdentity,
  sanitizeNodeId,
})
