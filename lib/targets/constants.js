/**
 * Built-in target identities.
 *
 * `kind` is persisted in quest records and is therefore stable; `label` is the
 * model-facing `target` value and follows the historical tool surface.
 * @module dsh-session-guild/lib/targets/constants
 */

export const BUILTIN_TARGETS = Object.freeze({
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
    description: 'guild-server hubs',
  }),
})

export const BUILTIN_TARGET_KINDS = Object.freeze(Object.values(BUILTIN_TARGETS).map(target => target.kind))
export const BUILTIN_TARGET_LABELS = Object.freeze(Object.values(BUILTIN_TARGETS).map(target => target.label))

