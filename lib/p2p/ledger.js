import { access } from '../shared/access.js'

/**
 * Durable idempotency ledger for commissions a peer accepted.
 *
 * The plugin otherwise keeps no state of its own: commission facts live in Session
 * logs. A remote publish is different because the publisher mints the commission id
 * and may retry after a lost response; without a durable `commissionId -> session`
 * record the retry would create a second Session on the receiver. This ledger
 * is deliberately tiny — ids and policy facts only, never commission text, never a
 * token — and it is the one file the plugin writes.
 *
 * Default location: `$DSH_HOME/session-guild/remote-commissions.json`, mode 0600.
 * @module dsh-session-guild/lib/p2p/ledger
 */

import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { common } from '../shared/common.js'

/** File that records accepted remote commissions, under the Harness home. */
function defaultLedgerFile() {
  return join(common.harnessHome(), 'session-guild', 'remote-commissions.json')
}

/** Keep only a plain, JSON-safe ledger entry. */
function normalizeEntry(value) {
  if (value === null || typeof value !== 'object') return undefined
  const commissionId = typeof value.commissionId === 'string' ? value.commissionId : ''
  const commissionSessionId = typeof value.commissionSessionId === 'string' ? value.commissionSessionId : ''
  if (commissionId === '' || commissionSessionId === '') return undefined
  const entry = { commissionId, commissionSessionId }
  for (const [key, field] of Object.entries({
    nodeId: 'nodeId',
    nodeName: 'nodeName',
    namespaceId: 'namespaceId',
    clientId: 'clientId',
    clientName: 'clientName',
    clientDescription: 'clientDescription',
    clientSessionId: 'clientSessionId',
    clientTitle: 'clientTitle',
    guildId: 'guildId',
    serverId: 'serverId',
    guildName: 'guildName',
    guildDescription: 'guildDescription',
    guildPublicKey: 'guildPublicKey',
    guildFingerprint: 'guildFingerprint',
    workspaceId: 'workspaceId',
    workspace: 'workspace',
    path: 'path',
    sandboxPermission: 'sandboxPermission',
    requestHash: 'requestHash',
    title: 'title',
  })) {
    if (typeof value[field] === 'string' && value[field] !== '') entry[key] = value[field]
  }
  if (Number.isSafeInteger(value.round) && value.round > 0) entry.round = value.round
  try {
    const group = access.normalizeGroup(value.group)
    if (group !== undefined) entry.group = group
  } catch {
    // Ignore a malformed group in an old ledger entry.
  }
  try {
    if (value.access !== undefined && value.access !== null) entry.access = access.normalizeAccess(value.access)
  } catch {
    // Ignore a malformed access mode in an old ledger entry.
  }
  if (Number.isSafeInteger(value.acceptedAt)) entry.acceptedAt = value.acceptedAt
  return entry
}

/**
 * A tiny append/rewrite ledger with atomic replacement.
 */
export class P2PCommissionLedger {
  /**
   * @param {{ file?: string, ttlMs?: number, logger?: object }} [options]
   */
  constructor({ file = defaultLedgerFile(), ttlMs = 7 * 24 * 60 * 60 * 1000, logger } = {}) {
    this.file = file
    this.ttlMs = ttlMs > 0 ? ttlMs : 7 * 24 * 60 * 60 * 1000
    this.logger = logger
    /** @type {Map<string, object>} */
    this.entries = new Map()
    this.loaded = false
    this.loading = undefined
    this.writing = Promise.resolve()
  }

  /** Load once; a missing or unreadable file starts empty. */
  async open() {
    if (this.loaded) return this
    if (this.loading !== undefined) {
      await this.loading
      return this
    }
    this.loading = (async () => {
      try {
        const text = await readFile(this.file, 'utf8')
        const parsed = JSON.parse(text)
        const entries = parsed !== null && typeof parsed === 'object'
          && parsed.entries !== null && typeof parsed.entries === 'object'
          ? parsed.entries
          : parsed
        if (Array.isArray(entries)) {
          // Very old/manual files may be an array of entries carrying their own id.
          for (const value of entries) {
            const entry = normalizeEntry(value)
            if (entry !== undefined) this.entries.set(entry.commissionId, entry)
          }
        } else if (entries !== null && typeof entries === 'object') {
          for (const [commissionId, value] of Object.entries(entries)) {
            const entry = normalizeEntry({ ...value, commissionId })
            if (entry !== undefined) this.entries.set(commissionId, entry)
          }
        }
      } catch (error) {
        if (error?.code !== 'ENOENT') {
          this.logger?.warn?.(`session-guild: 读取远端委托台账失败 ${this.file}：${String(error)}`)
        }
      }
      this.prune()
      this.loaded = true
    })()
    await this.loading
    return this
  }

  /** Drop entries older than the configured TTL. */
  prune(now = Date.now()) {
    for (const [commissionId, entry] of this.entries) {
      const acceptedAt = Number.isSafeInteger(entry.acceptedAt) ? entry.acceptedAt : 0
      if (acceptedAt > 0 && now - acceptedAt > this.ttlMs) this.entries.delete(commissionId)
    }
  }

  /**
   * @param {string} commissionId - publisher-minted commission id.
   * @returns {Promise<object | undefined>} the accepted entry.
   */
  async get(commissionId) {
    await this.open()
    return this.entries.get(String(commissionId))
  }

  /**
   * Add or replace one entry and persist the ledger.
   * @param {object} value - entry fields.
   * @returns {Promise<object>} the normalized entry.
   */
  async put(value) {
    await this.open()
    const entry = normalizeEntry({ ...value, acceptedAt: value.acceptedAt ?? Date.now() })
    if (entry === undefined) throw new Error('远端委托台账条目需要 commissionId 与 commissionSessionId')
    this.entries.set(entry.commissionId, entry)
    this.prune()
    await this.persist()
    return entry
  }

  /**
   * Remove one entry (used when delivery failed and the accepted session is
   * explicitly abandoned).
   * @param {string} commissionId - commission id.
   */
  async delete(commissionId) {
    await this.open()
    if (this.entries.delete(String(commissionId))) await this.persist()
  }

  /** @returns {Promise<object[]>} every accepted entry. */
  async all() {
    await this.open()
    return [...this.entries.values()]
  }

  /** Serialize writes; a failed write is logged but never breaks a request. */
  async persist() {
    const snapshot = { version: 1, entries: Object.fromEntries(this.entries) }
    const write = async () => {
      try {
        await mkdir(dirname(this.file), { recursive: true, mode: 0o700 })
        const temp = `${this.file}.${process.pid}.${Math.random().toString(16).slice(2)}.tmp`
        await writeFile(temp, `${JSON.stringify(snapshot, null, 2)}\n`, { mode: 0o600 })
        await rename(temp, this.file)
      } catch (error) {
        this.logger?.warn?.(`session-guild: 写入远端委托台账失败 ${this.file}：${String(error)}`)
      }
    }
    this.writing = this.writing.then(write, write)
    await this.writing
  }
}

export const ledger = Object.freeze({ defaultLedgerFile })
