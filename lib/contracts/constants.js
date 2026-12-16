/**
 * Built-in implementation identities.
 *
 * `kind` is persisted in commission records and is therefore stable; `label` is the
 * model-facing `implementation` value and follows the historical tool surface.
 * @module dsh-session-guild/lib/contracts/constants
 */

export const BUILTIN_IMPLEMENTATIONS = Object.freeze({
  local: Object.freeze({
    kind: 'local',
    label: 'local',
    description: '本节点的工作区',
  }),
  remote: Object.freeze({
    kind: 'remote',
    label: 'remote',
    description: '插件之间直连的节点',
  }),
  server: Object.freeze({
    kind: 'server',
    label: 'guild-server',
    description: 'Guild Server',
  }),
})

export const BUILTIN_IMPLEMENTATION_KINDS = Object.freeze(Object.values(BUILTIN_IMPLEMENTATIONS).map(implementation => implementation.kind))
export const BUILTIN_IMPLEMENTATION_LABELS = Object.freeze(Object.values(BUILTIN_IMPLEMENTATIONS).map(implementation => implementation.label))
