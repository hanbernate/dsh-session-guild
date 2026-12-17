/**
 * One public Commission snapshot, shared by every tool result.
 *
 * The shape is implementation-agnostic: a commission's identity, target,
 * lifecycle and common metadata. Anything an implementation alone knows
 * (remote node identity, future transport details) lives in the opaque
 * `extra` object. Tools never inspect or validate `extra`; it is passed
 * through exactly as the implementation supplied it.
 * @module dsh-session-guild/lib/shared/commission-view
 */

import { access } from './access.js'
import { fileRefs } from './file-refs.js'
import { fileSchema } from './file-schema.js'
import { records } from './records.js'

/** Machine-visible Commission schema. */
const commissionSchema = {
  type: 'object',
  properties: {
    commissionId: { type: 'string' },
    title: { type: 'string' },
    workspace: { type: 'string' },
    status: { type: 'string' },
    round: { type: 'integer' },
    selection: {
      type: 'object',
      properties: {
        provider: { type: 'string' },
        model: { type: 'string' },
        reasoningEffort: { type: 'string' },
      },
      required: ['provider', 'model'],
      additionalProperties: false,
    },
    group: { type: 'string' },
    access: {
      type: 'object',
      properties: {
        owner: { type: 'string' },
        group: { type: 'string' },
        other: { type: 'string' },
      },
      required: ['owner', 'group', 'other'],
      additionalProperties: false,
    },
    sandboxPermission: { type: 'string' },
    files: fileSchema.fileRefsSchema,
    jobId: { type: 'string' },
    delivery: { type: 'string' },
    archived: { type: 'boolean' },
    running: { type: 'boolean' },
    notes: { type: 'array', items: { type: 'string' } },
    extra: {
      description: '由实现自行定义和消费的附加数据；工具不校验其内部结构。',
    },
  },
  required: ['commissionId', 'title', 'workspace', 'status', 'round'],
  additionalProperties: false,
}

const DELIVERY_MODES = new Set(['job', 'prompt', 'remote'])

function textOf(value) {
  return typeof value === 'string' && value !== '' ? value : undefined
}

/**
 * Project one record-like object into the public Commission shape.
 * @param {object} fields - internal record or result fields.
 * @param {{
 *   observed?: { archived?: boolean, running?: boolean },
 *   notes?: string[],
 *   sandboxPermission?: boolean,
 * }} [options] - live observation and result-level notes.
 * @returns {object} public Commission.
 */
function projectCommission(fields, options = {}) {
  const source = fields ?? {}
  const commissionId = String(source.commissionId ?? source.id ?? '')
  const result = {
    commissionId,
    title: String(source.title ?? source.label ?? commissionId),
    workspace: String(source.workspace ?? ''),
    status: String(source.status ?? records.RECORD_STATUS.InProgress),
    round: Number.isSafeInteger(source.round) && source.round > 0 ? source.round : 1,
  }

  const selection = records.selectionRecord(source.selection)
  if (selection !== undefined) result.selection = selection

  try {
    const group = access.normalizeGroup(source.group)
    if (group !== undefined) result.group = group
  } catch {
    // A malformed legacy ACL field must not break the whole projection.
  }
  try {
    if (source.access !== undefined && source.access !== null) {
      result.access = access.normalizeAccess(source.access)
    }
  } catch {
    // Same.
  }

  if (options.sandboxPermission !== false) {
    const sandboxPermission = textOf(source.sandboxPermission)
    if (sandboxPermission !== undefined) result.sandboxPermission = sandboxPermission
  }

  const files = fileRefs.normalizeFileRefs(source.files)
  if (files.length > 0) result.files = files

  const jobId = textOf(source.jobId)
  if (jobId !== undefined) result.jobId = jobId
  if (DELIVERY_MODES.has(source.delivery)) result.delivery = source.delivery

  if (typeof source.archived === 'boolean') result.archived = source.archived
  if (typeof source.running === 'boolean') result.running = source.running
  if (typeof options.observed?.archived === 'boolean') result.archived = options.observed.archived
  if (typeof options.observed?.running === 'boolean') result.running = options.observed.running

  const notes = []
  if (Array.isArray(source.notes)) {
    for (const note of source.notes) {
      if (typeof note === 'string' && note !== '') notes.push(note)
    }
  }
  if (typeof source.note === 'string' && source.note !== '') notes.push(source.note)
  if (Array.isArray(options.notes)) {
    for (const note of options.notes) {
      if (typeof note === 'string' && note !== '') notes.push(note)
    }
  }
  if (notes.length > 0) result.notes = notes

  if (source.extra !== undefined && source.extra !== null) result.extra = source.extra
  return result
}

/** Public helpers and constants for this module. */
export const commissionView = Object.freeze({
  commissionSchema,
  commissionView: projectCommission,
})
