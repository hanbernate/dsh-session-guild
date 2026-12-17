/**
 * Model-facing file reference schema shared by the commission/report tools.
 *
 * The envelope is structural; protocol-specific data lives in `location.extra`
 * and is intentionally untyped so the tool layer never validates it.
 * @module dsh-session-guild/lib/shared/file-schema
 */

/** One file location: protocol id plus unvalidated protocol data. */
const fileLocationSchema = {
  type: 'object',
  description: '文件的唯一位置。协议实现自行解释 extra；工具不校验其内部结构。',
  properties: {
    protocol: { type: 'string' },
    extra: { description: '由文件协议实现自行定义和消费的数据；工具不校验其内部结构。' },
  },
  required: ['protocol'],
  additionalProperties: false,
}

/** One file reference; bytes never appear here. */
const fileRefSchema = {
  type: 'object',
  description: '文件引用：名字、可选大小/摘要，以及一个由协议定位的位置。',
  properties: {
    name: { type: 'string' },
    bytes: { type: 'integer' },
    sha256: { type: 'string' },
    location: fileLocationSchema,
  },
  required: ['name', 'location'],
  additionalProperties: false,
}

/** An array of file references. */
const fileRefsSchema = {
  type: 'array',
  items: fileRefSchema,
}

/** Public helpers and constants for this module. */
export const fileSchema = Object.freeze({
  fileLocationSchema,
  fileRefSchema,
  fileRefsSchema,
})
