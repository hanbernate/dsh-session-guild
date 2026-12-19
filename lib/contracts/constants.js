/**
 * Built-in implementation identities.
 *
 * `kind` is persisted in commission records and is therefore stable; `label` is the
 * model-facing `implementation` value and follows the historical tool surface.
 * @module dsh-session-guild/lib/contracts/constants
 */

/**
 * @typedef {'local' | 'p2p' | 'server'} BuiltinImplementationKind
 * @typedef {'local' | 'p2p' | 'guild-server'} BuiltinImplementationLabel
 */

const BUILTIN_IMPLEMENTATIONS = Object.freeze({
  local: Object.freeze({
    kind: /** @type {'local'} */ ('local'),
    label: /** @type {'local'} */ ('local'),
    description: '本节点的工作区',
  }),
  p2p: Object.freeze({
    kind: /** @type {'p2p'} */ ('p2p'),
    label: /** @type {'p2p'} */ ('p2p'),
    description: '插件之间直连的节点',
  }),
  server: Object.freeze({
    kind: /** @type {'server'} */ ('server'),
    label: /** @type {'guild-server'} */ ('guild-server'),
    description: 'Guild Server',
  }),
})

/** @type {readonly BuiltinImplementationKind[]} */
const BUILTIN_IMPLEMENTATION_KINDS = Object.freeze(Object.values(BUILTIN_IMPLEMENTATIONS).map(implementation => implementation.kind))
/** @type {readonly BuiltinImplementationLabel[]} */
const BUILTIN_IMPLEMENTATION_LABELS = Object.freeze(Object.values(BUILTIN_IMPLEMENTATIONS).map(implementation => implementation.label))

export const constants = Object.freeze({
  BUILTIN_IMPLEMENTATIONS,
  BUILTIN_IMPLEMENTATION_KINDS,
  BUILTIN_IMPLEMENTATION_LABELS,
})
