/**
 * Guild Server wire contract (guild-api v1).
 *
 * Request bodies, unwrapped response `data` payloads and SSE event payloads
 * exchanged between this plugin and a Guild Server. Every non-streaming
 * response is wrapped in `GuildServerEnvelope`; SSE frames are not.
 */

import type { CommissionStatus, FileRef, GuildArtifact, RemoteExtra, ReportOutcome } from './domain.js'

/** Unified Guild Server response envelope. */
export interface GuildServerEnvelope<T> {
  /** Empty string on success; a stable wire error code otherwise. */
  code: string
  error?: string | null
  traceId?: string | null
  data: T
}

/**
 * Wire error codes the plugin knows. Any other non-empty `code` is mapped to
 * the retry class `request` (see `docs/remote.md` §5.5).
 */
export type GuildServerErrorCode =
  | 'request'
  | 'unauthorized'
  | 'forbidden'
  | 'not-found'
  | 'conflict'
  | 'unreachable'
  | 'timeout'
  | 'server'
  | 'node-offline'
  | 'workspace-not-found'
  | 'quota-exceeded'
  | 'rate-limited'
  | 'blob-expired'

/**
 * jsonbom tree for `POST /availableNodes`. Keys are response field names, not
 * `@BomMapping` source paths. The current community server's `Workspace` only
 * exposes `id` and `title`; the plugin requirements `description` and
 * `descriptionUpdatedAt` are not requested here (see docs/remote.md §5.3).
 */
export interface GuildServerAvailableNodesBom {
  nodes: {
    id: string
    name: string
    description: string
    groups: readonly string[]
    workspaces: {
      id: string
      title: string
    }
  }
}

/** Request body of `POST /availableNodes`. */
export interface GuildServerAvailableNodesRequest {
  nodeId?: string
  group?: string
  bom: GuildServerAvailableNodesBom
}

/** One workspace nested under an available node. */
export interface GuildServerAvailableWorkspace {
  id: string
  title: string
  description?: string
  descriptionUpdatedAt?: string
}

/** One available node in the discovery response. */
export interface GuildServerAvailableNode {
  id: string
  name: string
  description?: string
  groups?: string[]
  workspaces?: GuildServerAvailableWorkspace[]
}

/** Unwrapped `data` of `POST /availableNodes`. */
export interface GuildServerAvailableNodesData {
  nodes: GuildServerAvailableNode[]
}

/** One workspace entry of `POST /workspaces`. */
export interface GuildServerWorkspaceRegistration {
  id: string
  title: string
  description?: string
  descriptionUpdatedAt?: string
}

/** Request body of `POST /workspaces` (a full snapshot). */
export interface GuildServerRegisterWorkspacesRequest {
  workspaces: GuildServerWorkspaceRegistration[]
}

/** Unwrapped `data` of `POST /workspaces`. */
export interface GuildServerRegisterWorkspacesData {
  count: number
}

/** Publish routing metadata: why this machine/workspace and how it was chosen. */
export interface GuildServerRouting {
  reason: string
  source: 'user_selected' | 'model_inferred'
}

/** The original client block carried by publish requests and assigned events. */
export interface GuildServerPublishClient {
  nodeId?: string
  nodeName?: string
  description?: string
  sessionId?: string
  title?: string
}

/** Request body of `POST /commissions/publish`. */
export interface GuildServerPublishRequest {
  workspace: string
  title: string
  commission: string
  questValue?: number
  sandboxPermission?: string
  group?: string
  access: string
  routing: GuildServerRouting
  client: GuildServerPublishClient
  files?: FileRef[]
}

/** Relay attribution added by the Guild Server to a publish response. */
export interface GuildServerPublishRelay {
  originNodeId?: string
  targetNodeId?: string
}

/** Unwrapped `data` of `POST /commissions/publish`. */
export interface GuildServerPublishData {
  commissionId: string
  duplicate?: boolean
  notes?: string[]
  relay?: GuildServerPublishRelay
}

/**
 * jsonbom tree for the batch query `POST /commissions`. Keys are response field
 * names: the receiving group is `group`, not `groupId`. The current community
 * server's query path (`CommissionView` -> `Commission`) only fills these
 * fields; plugin requirements the server does not provide yet are recorded in
 * docs/remote.md §5.3 and are intentionally absent here.
 *
 * List fields (`artifacts`, `files`, ...) are initialized as empty lists by the
 * server and may serialize as `[]` even when not selected by this BOM. `[]` is a
 * wire default, not proof of selection; only unselected scalar fields stay
 * null/absent.
 */
export interface GuildServerCommissionsQueryBom {
  commissions: {
    commissionId: string
    status: string
    outcome: string
    summary: string
    round: string
    title: string
    group: string
    access: string
    artifacts: {
      file: string
      description: string
    }
    files: {
      digest: string
      name: string
      bytes: string
    }
    checkedAt: string
    code: string
    error: string
  }
}

/** Request body of the `POST /commissions` batch query (max 200 ids). */
export interface GuildServerCommissionsQueryRequest {
  commissionIds: string[]
  bom: GuildServerCommissionsQueryBom
}

/** Pending question set by an `ask` report. */
export interface GuildServerQuestion {
  text: string
  askedAt: number
}

/**
 * Commission ACL as the community Guild Server currently serializes it.
 * The plugin also accepts the three-digit octal string form used by the direct
 * implementation; see `lib/shared/access.js`.
 */
export interface GuildServerCommissionAcl {
  owner: string
  group: string
  other: string
}

/**
 * Status fields shared by a `Commission` query row and a `commission.reported`
 * SSE event. `status` differs between the two: a query row carries the
 * commission state, a reported event carries the report outcome; each
 * concrete type narrows it.
 */
export interface GuildServerStatusFields {
  commissionId: string
  status?: string
  outcome?: ReportOutcome
  round?: number
  reportSeq?: number
  acceptance?: 'pending' | 'accepted'
  question?: GuildServerQuestion | null
  summary?: string
  suggestedWorkspace?: string
  workspaceDescriptionUpdatedAt?: string
  artifacts?: GuildArtifact[]
  files?: FileRef[]
  group?: string
  access?: string | GuildServerCommissionAcl
  archived?: boolean
  running?: boolean
  active?: boolean
  checkedAt?: number
  extra?: RemoteExtra
  code?: string
  error?: string
}

/**
 * One `Commission` row returned by `POST /commissions`. A missing/unreadable
 * item is the same shape with `status: "missing"` plus item-level `code`/`error`.
 * The plugin's current BOM does not request `files`, so rows observed by this
 * plugin do not carry reported files; the wire may still carry `files: []` as
 * the server's default list value (see `docs/remote.md` §5.3 and `status.js`).
 */
export interface GuildServerCommission extends GuildServerStatusFields {
  status: CommissionStatus | 'missing'
  title?: string
}

/** Unwrapped `data` of the `POST /commissions` batch query. */
export interface GuildServerCommissionsQueryData {
  commissions: GuildServerCommission[]
}

/** Request body of `POST /commissions/{commissionId}/append`. */
export interface GuildServerAppendRequest {
  commissionId?: string
  message: string
  round: number
  files?: FileRef[]
}

/** Request body of `POST /commissions/{commissionId}/resume`; `{}` is valid. */
export interface GuildServerResumeRequest {
  commissionId?: string
}

/** Unwrapped `data` of `POST /commissions/{commissionId}/resume`. */
export interface GuildServerResumeData {
  restored: boolean
  delivered: boolean
}

/** Request body of `POST /commissions/{commissionId}/report`. */
export interface GuildServerReportRequest {
  commissionId?: string
  round: number
  reportSeq: number
  status: ReportOutcome
  summary: string
  artifacts?: GuildArtifact[]
  files?: FileRef[]
  suggestedWorkspace?: string
  workspaceDescriptionUpdatedAt?: string
}

/** Empty `data` returned by append/report acknowledgements. */
export type GuildServerEmptyData = Record<string, never>

/** Unwrapped `data` of `POST /blobs`. */
export interface GuildServerBlobUploadData {
  digest: string
  bytes: number
}

/** SSE `ready` payload. It is not an envelope and carries no `type`. */
export interface GuildServerReadyPayload {
  node: {
    id: string
    name?: string
  }
  description?: string
}

/** The Guild Server's own identity added to a forwarded `commission.assigned`. */
export interface GuildServerGuildInfo {
  nodeId: string
  nodeName?: string
  description?: string
  publicKey?: string
  fingerprint?: string
}

/** SSE `commission.assigned`: a new commission forwarded to the receiving node. */
export interface GuildServerAssignedPayload {
  type: 'commission.assigned'
  commissionId: string
  workspace: string
  title?: string
  commission: string
  questValue?: number
  sandboxPermission?: string
  group?: string
  access?: string | GuildServerCommissionAcl
  routing: GuildServerRouting
  client?: GuildServerPublishClient
  guild: GuildServerGuildInfo
  files?: FileRef[]
  round?: number
}

/** SSE `commission.appended`: a follow-up or next round for the same commission. */
export interface GuildServerAppendedPayload {
  type: 'commission.appended'
  commissionId: string
  message: string
  round?: number
  files?: FileRef[]
}

/** SSE `commission.resumed`: wake or restore the commission session. */
export interface GuildServerResumedPayload {
  type: 'commission.resumed'
  commissionId: string
}

/** SSE `commission.reported`: a report produced by the receiving node. */
export interface GuildServerReportedPayload extends GuildServerStatusFields {
  type: 'commission.reported'
  round: number
  status?: ReportOutcome
}

/** Payload of any commission SSE event (both directions share one stream). */
export type GuildServerEventPayload =
  | GuildServerAssignedPayload
  | GuildServerAppendedPayload
  | GuildServerResumedPayload
  | GuildServerReportedPayload

/** Payload of a downlink event applied by the receiving node. */
export type GuildServerDownlinkPayload =
  | GuildServerAssignedPayload
  | GuildServerAppendedPayload
  | GuildServerResumedPayload

/** Status-shaped payloads applied by the shared status layer. */
export type GuildServerStatusPayload = GuildServerCommission | GuildServerReportedPayload
