/**
 * One public Commission snapshot, shared by every tool result.
 *
 * The shape is implementation-agnostic: a commission's identity, target,
 * lifecycle and common metadata. Anything an implementation alone knows lives
 * in the opaque `extra` object. Tools never inspect or validate `extra`; it is
 * passed through exactly as the implementation supplied it.
 * @module dsh-session-guild/lib/shared/commission-view
 */

import { fileRefs, fileSchema } from './files.js'
import { records } from './records.js'
import { common } from './common.js'

/** @typedef {import('../../types/domain.js').CommissionRecord} CommissionRecord */
/** @typedef {import('../../types/domain.js').CommissionView} CommissionView */
/** @typedef {import('../../types/domain.js').CommissionStatus} CommissionStatus */

/** Machine-visible Commission schema. */
const commissionSchema = {
  type: 'object',
  properties: {
    commissionId: { type: 'string' },
    implementation: { type: 'string' },
    title: { type: 'string' },
    workspace: { type: 'string' },
    status: { type: 'string' },
    round: { type: 'integer' },
    acceptance: { type: 'string', enum: ['pending', 'accepted'] },
    question: {
      type: 'object',
      properties: {
        text: { type: 'string' },
        askedAt: { type: 'number' },
      },
      required: ['text', 'askedAt'],
      additionalProperties: false,
    },
    suggestedWorkspace: { type: 'string' },
    workspaceDescriptionUpdatedAt: { type: 'string' },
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

/**
 * Project one record-like object into the public Commission shape.
 * @param {CommissionRecord | undefined} fields - internal record or result fields.
 * @param {{
 *   observed?: import('../../types/domain.js').ObserveResult,
 *   notes?: string[],
 *   sandboxPermission?: boolean,
 * }} [options] - live observation and result-level notes.
 * @returns {CommissionView} public Commission.
 */
function projectCommission(fields, options = {}) {
  const source = fields ?? /** @type {CommissionRecord} */ ({})
  const commissionId = String(source.commissionId ?? source.id ?? '')
  /** @type {CommissionView} */
  const result = {
    commissionId,
    title: String(source.title ?? source.label ?? commissionId),
    workspace: String(source.workspace ?? ''),
    status: /** @type {CommissionStatus} */ (String(source.status ?? records.RECORD_STATUS.InProgress)),
    round: Number.isSafeInteger(source.round) && source.round > 0 ? source.round : 1,
  }

  const implementation = common.textOf(source.implementation)
  if (implementation !== undefined) result.implementation = implementation

  if (options.sandboxPermission !== false) {
    const sandboxPermission = common.textOf(source.sandboxPermission)
    if (sandboxPermission !== undefined) result.sandboxPermission = sandboxPermission
  }

  const files = fileRefs.normalizeFileRefs(source.files)
  if (files.length > 0) result.files = files

  if (source.acceptance === 'pending' || source.acceptance === 'accepted') {
    result.acceptance = source.acceptance
  }
  if (common.isObject(source.question)
    && typeof source.question.text === 'string' && source.question.text !== ''
    && typeof source.question.askedAt === 'number' && Number.isFinite(source.question.askedAt)) {
    result.question = { text: source.question.text, askedAt: source.question.askedAt }
  }
  const suggestedWorkspace = common.textOf(source.suggestedWorkspace)
  if (suggestedWorkspace !== undefined) result.suggestedWorkspace = suggestedWorkspace
  const workspaceDescriptionUpdatedAt = common.textOf(source.workspaceDescriptionUpdatedAt)
  if (workspaceDescriptionUpdatedAt !== undefined) result.workspaceDescriptionUpdatedAt = workspaceDescriptionUpdatedAt

  const jobId = common.textOf(source.jobId)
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
