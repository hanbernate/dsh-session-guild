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
    description: "this node's workspaces",
  }),
  remote: Object.freeze({
    kind: 'remote',
    label: 'remote',
    description: 'direct plugin-to-plugin peers',
  }),
  server: Object.freeze({
    kind: 'server',
    label: 'guild-server',
    description: 'Guild Server',
  }),
})

export const BUILTIN_IMPLEMENTATION_KINDS = Object.freeze(Object.values(BUILTIN_IMPLEMENTATIONS).map(implementation => implementation.kind))
export const BUILTIN_IMPLEMENTATION_LABELS = Object.freeze(Object.values(BUILTIN_IMPLEMENTATIONS).map(implementation => implementation.label))

