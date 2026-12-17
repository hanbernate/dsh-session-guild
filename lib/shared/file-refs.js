/**
 * File references carried by commissions, reports and tool results.
 *
 * A file reference describes one file and **one** location. Bytes never ride
 * the reference: `location` names a protocol and holds whatever that protocol
 * needs in `extra`. File protocol implementations own everything inside
 * `extra`; the tool layer only checks the envelope (`name`, optional size and
 * content hash, and a location with a non-empty protocol id) and never
 * interprets or rewrites protocol-specific fields.
 *
 * A protocol implementation may keep several backing copies of a file behind
 * one location; the reference deliberately has no replica list and no
 * protocol-specific fields beside `extra`.
 * @module dsh-session-guild/lib/shared/file-refs
 */

/** Protocol ids used by the bundled file locations. */
const FILE_PROTOCOL = Object.freeze({
  local: 'local',
  receiverBlob: 'receiver-blob',
  peerBlob: 'peer-blob',
  guildServer: 'guild-server',
})

/** Protocol ids reserved for the bundled implementations. */
const BUILTIN_FILE_PROTOCOLS = Object.freeze(Object.values(FILE_PROTOCOL))

/** Stable id shape for a protocol. */
const PROTOCOL_ID = /^[a-z][a-z0-9._-]*$/u

/** `sha256:<64 lowercase hex>`. */
const SHA256_DIGEST = /^sha256:[a-f0-9]{64}$/u

/** Whether one value is a well-formed sha256 content digest. */
function isDigest(value) {
  return typeof value === 'string' && SHA256_DIGEST.test(value)
}

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/**
 * Normalize one location. Unknown top-level fields are dropped: protocol
 * specific data belongs in `extra`, which is kept verbatim.
 * @param {unknown} value - raw location.
 * @returns {{ protocol: string, extra?: unknown } | undefined} location.
 */
function normalizeLocation(value) {
  if (!isObject(value)) return undefined
  const protocol = typeof value.protocol === 'string' ? value.protocol.trim() : ''
  if (!PROTOCOL_ID.test(protocol)) return undefined
  const location = { protocol }
  if (value.extra !== undefined) location.extra = value.extra
  return location
}

/**
 * Normalize one file reference. `bytes` and `sha256` are optional because a
 * protocol may only learn them while pulling the bytes.
 * @param {unknown} value - raw file reference.
 * @returns {{ name: string, bytes?: number, sha256?: string, location: { protocol: string, extra?: unknown } } | undefined}
 */
function normalizeFileRef(value) {
  if (!isObject(value)) return undefined
  const name = typeof value.name === 'string' ? value.name.trim() : ''
  if (name === '') return undefined
  const location = normalizeLocation(value.location)
  if (location === undefined) return undefined
  const file = { name }
  if (Number.isSafeInteger(value.bytes) && value.bytes >= 0) file.bytes = value.bytes
  if (typeof value.sha256 === 'string' && value.sha256 !== '') file.sha256 = value.sha256
  file.location = location
  return file
}

/** Stable identity for deduplication; protocol-specific `extra` is part of it. */
function fileRefKey(file) {
  let location
  try {
    location = JSON.stringify(file?.location ?? null)
  } catch {
    location = String(file?.location?.protocol ?? '')
  }
  return `${String(file?.name ?? '')}\u0000${location}`
}

/**
 * Normalize a file reference list, dropping malformed entries and duplicate
 * name+location pairs. No protocol-specific field is interpreted.
 * @param {unknown} values - raw `files` array.
 * @param {number} [limit] - maximum entries; callers pass the local limit.
 * @returns {Array<{ name: string, bytes?: number, sha256?: string, location: object }>}
 */
function normalizeFileRefs(values, limit = Number.POSITIVE_INFINITY) {
  if (!Array.isArray(values)) return []
  const result = []
  const seen = new Set()
  for (const value of values) {
    const file = normalizeFileRef(value)
    if (file === undefined) continue
    const key = fileRefKey(file)
    if (seen.has(key)) continue
    seen.add(key)
    result.push(file)
    if (result.length >= limit) break
  }
  return result
}

/**
 * Build one normalized file reference.
 * @param {{
 *   name: string,
 *   bytes?: number,
 *   sha256?: string,
 *   location: { protocol: string, extra?: unknown },
 * }} fields - file fields.
 * @returns {{ name: string, bytes?: number, sha256?: string, location: object }}
 */
function makeFileRef(fields) {
  const file = normalizeFileRef(fields)
  if (file === undefined) throw new Error('文件引用必须包含 name 和有效的 location')
  return file
}

/** Public helpers and constants for this module. */
export const fileRefs = Object.freeze({
  FILE_PROTOCOL,
  BUILTIN_FILE_PROTOCOLS,
  SHA256_DIGEST,
  isDigest,
  normalizeLocation,
  normalizeFileRef,
  fileRefKey,
  normalizeFileRefs,
  makeFileRef,
})
