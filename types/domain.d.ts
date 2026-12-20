/**
 * Shared domain contracts for local, p2p, and guild-server implementations.
 *
 * Implementation-owned data stays in the opaque `extra` object; all fields
 * here are the public tool / record / event vocabulary shared across
 * implementations.
 */

import type { HostContext, Logger, ModelSelection, SessionLike, ToolExec } from './host.js'

export type { HostContext, Logger, ModelSelection, SessionLike, ToolExec }

export type JsonPrimitive = string | number | boolean | null
export type JsonValue = JsonPrimitive | JsonValue[] | { [key: string]: JsonValue }
export type JsonObject = { [key: string]: JsonValue }
export type JsonSchema = Record<string, unknown>

export interface GuildContentBlock {
  type: string
  text?: string
  [key: string]: unknown
}

export interface FileLocation {
  protocol: string
  extra?: unknown
}

export interface FileRef {
  name: string
  bytes?: number
  sha256?: string
  location: FileLocation
}

export type FileSource =
  | { kind: 'attachment'; ref: unknown; name: string; bytes?: number }
  | { kind: 'path'; path: string; name: string; bytes?: number }

export interface FileLimits {
  maxFileBytes: number
  maxFilesPerSet: number
  maxFileSetBytes: number
}

export interface FilePart {
  type: 'file'
  receiptId: string
}

export interface StagedFile {
  name: string
  bytes: number
  sha256: string
}

export interface GuildArtifact {
  path: string
  description?: string
  exists?: boolean
  bytes?: number
  isDirectory?: boolean
  artifactLine?: string
}

export type CommissionStatus =
  | 'in_progress'
  | 'completed'
  | 'declined'
  | 'cancelled'
  | 'failed'
  | 'unknown'

export type DeliveryMode = 'job' | 'prompt' | 'remote'
export type ReportOutcome = 'ask' | 'accepted' | 'declined' | 'completed'
export type RecordKind = 'guild.commission' | 'guild.report'
export type RemoteErrorCode =
  | 'unreachable'
  | 'timeout'
  | 'unauthorized'
  | 'not-found'
  | 'conflict'
  | 'request'
  | 'server'
  | 'protocol'
  | 'not-configured'

export interface AuthIdentity {
  algorithm?: string
  nodeId?: string
  privateKey?: unknown
  publicKey?: unknown
  publicKeyBase64?: string
  fingerprint?: string
}

export interface CodedError extends Error {
  code?: string
  status?: number
}

export interface HttpError extends CodedError {
  status: number
}

export interface OperationLease {
  kind: 'append' | 'report'
  token: string
  round?: number
}

export interface GuildCommissionBlock {
  kind: 'guild.commission'
  commissionId: string
  clientSessionId?: string
  commissionSessionId?: string
  workspace?: string
  workspacePath?: string
  sandboxPermission?: string
  delivery?: DeliveryMode
  implementation?: string
  round?: number
  jobId?: string
  title?: string
  files?: FileRef[]
  extra?: Record<string, unknown>
  [key: string]: unknown
}

export interface GuildReportBlock {
  kind: 'guild.report'
  commissionId: string
  commissionSessionId?: string
  to?: string
  implementation?: string
  round?: number
  reportSeq?: number
  outcome?: ReportOutcome
  summary?: string
  askedAt?: number
  artifacts?: GuildArtifact[]
  files?: FileRef[]
  suggestedWorkspace?: string
  workspaceDescriptionUpdatedAt?: string
  extra?: Record<string, unknown>
  [key: string]: unknown
}

export type GuildRecordBlock = GuildCommissionBlock | GuildReportBlock

export interface CommissionRecord {
  id: string
  status: CommissionStatus
  commissionId?: string
  implementation?: string
  clientSessionId?: string
  clientId?: string
  commissionSessionId?: string
  workspaceId?: string
  workspace?: string
  workspacePath?: string
  sandboxPermission?: string
  commission?: string
  title?: string
  label?: string
  delivery?: DeliveryMode
  jobId?: string
  round?: number
  reportSeq?: number
  acceptance?: 'pending' | 'accepted'
  question?: { text: string; askedAt: number }
  outcome?: ReportOutcome
  summary?: string
  suggestedWorkspace?: string
  workspaceDescriptionUpdatedAt?: string
  artifacts?: GuildArtifact[]
  files?: FileRef[]
  extra?: Record<string, unknown>
  note?: string
  notes?: string[]
  pendingFiles?: FileRef[]
  pendingFilesRound?: number
  operation?: OperationLease
  reportedAt?: number
  deliveredAt?: number
  resumedAt?: number
  resumeCount?: number
  archived?: boolean
  running?: boolean
  active?: boolean
  live?: boolean
  report?: { round?: number; result: string }
  selection?: ModelSelection
  nodeId?: string
  acceptedAt?: number
  [key: string]: unknown
}

export interface CommissionView {
  commissionId: string
  title: string
  workspace: string
  status: CommissionStatus
  round: number
  acceptance?: 'pending' | 'accepted'
  question?: { text: string; askedAt: number }
  suggestedWorkspace?: string
  workspaceDescriptionUpdatedAt?: string
  implementation?: string
  sandboxPermission?: string
  files?: FileRef[]
  jobId?: string
  delivery?: DeliveryMode
  archived?: boolean
  running?: boolean
  notes?: string[]
  extra?: Record<string, unknown>
  [key: string]: unknown
}

export interface GuildActionMap {
  [key: string]: unknown
}

export interface PermissionRequest {
  action: string
  principal?: GuildPrincipal
  resource?: { workspaceId?: string; commissionId?: string; [key: string]: unknown }
  requestedSandboxPermission?: string
  [key: string]: unknown
}

export interface PermissionDecision {
  allow: boolean
  grantedPermission?: string
  notes?: string[]
  code?: string
  [key: string]: unknown
}

export interface GuildPrincipal {
  nodeId: string
  [key: string]: unknown
}

export interface PermissionPreset {
  name?: string
  sandbox?: string
  approval?: string
  [key: string]: unknown
}

export interface PublishArgs {
  implementation?: string
  workspace: string
  commission: string
  files?: string[]
  title: string
  sandboxPermission?: string
  provider?: string
  model?: string
  reasoningEffort?: string
  group?: string
  access?: string
  routingReason?: string
  routingSource?: 'user_selected' | 'model_inferred'
}

export interface AppendArgs {
  commissionId: string
  message: string
  files?: string[]
}

export interface ReportArgs {
  summary: string
  outcome?: ReportOutcome
  files?: string[]
  artifacts?: Array<{ path: string; description?: string }>
  suggestedWorkspace?: string
  workspaceDescriptionUpdatedAt?: string
}

export interface ResumeArgs {
  commissionIds?: string[]
}

export interface CollectArgs {
  commissionId: string
}

export interface ListWorkspacesArgs {
  group?: string
}

export interface ListCommissionsArgs {
  [key: string]: unknown
}

export interface PublishResult {
  commission: CommissionView
}

export interface AppendResult {
  commission: CommissionView
  delivered: boolean
}

export interface ReportReceipt {
  delivered: boolean
  delivery: DeliveryMode
  settled: boolean
  to: string
  commissionId: string
  round: number
  reportSeq?: number
  outcome: ReportOutcome
  suggestedWorkspace?: string
  workspaceDescriptionUpdatedAt?: string
  jobId?: string
  note?: string
  files?: FileRef[]
  artifacts?: GuildArtifact[]
  [key: string]: unknown
}

export interface ResumeOutcome {
  commissionId: string
  sessionId: string
  restored: boolean
  delivered: boolean
  note?: string
  [key: string]: unknown
}

export interface ObserveResult {
  archived?: boolean
  running?: boolean
  active?: boolean
  notes?: string[]
  [key: string]: unknown
}

export interface WorkspaceDiscoveryRow {
  id?: string
  title?: string
  description?: string
  descriptionUpdatedAt?: string
  path?: string
  current?: boolean
  node?: string
  routingId?: string
  implementation?: string
  group?: string
  [key: string]: unknown
}

export interface NodeDiscoveryRow {
  id?: string
  name?: string
  url?: string
  description?: string
  groups?: string[]
  implementation?: string
  [key: string]: unknown
}

export interface WorkspaceDiscoveryResult {
  workspaces: WorkspaceDiscoveryRow[]
  nodes?: NodeDiscoveryRow[]
  localError?: string
  error?: string
  [key: string]: unknown
}

export interface PublishToolResult {
  pendingBlock: GuildContentBlock
  result: PublishResult
}

export interface AppendToolResult {
  pendingBlock: GuildContentBlock
  result: AppendResult
}

export interface OperationRequestMap {
  listWorkspaces: { args: ListWorkspacesArgs; exec: ToolExec }
  publish: { args: PublishArgs; exec: ToolExec }
  observe: { record: CommissionRecord; exec: ToolExec }
  refresh: { record: CommissionRecord; exec: ToolExec }
  append: { record: CommissionRecord; args: AppendArgs; exec: ToolExec }
  resume: { record: CommissionRecord; exec: ToolExec }
  report: { record: CommissionRecord; args: ReportArgs; exec: ToolExec }
}

export interface OperationResultMap {
  listWorkspaces: WorkspaceDiscoveryResult
  publish: PublishToolResult
  observe: ObserveResult
  refresh: string | undefined
  append: AppendToolResult
  resume: ResumeOutcome
  report: ReportReceipt
}

export type OperationName = keyof OperationRequestMap

export interface ImplementationCommissions {
  get(id: string): CommissionRecord | undefined
  all(): CommissionRecord[]
  byClient(sessionId: string): CommissionRecord[]
  byAgent(sessionId: string): CommissionRecord | undefined
  ensureClient(session: SessionLike): Promise<void>
  ensureAgent(session: SessionLike): Promise<void>
  add(record: CommissionRecord | Record<string, unknown>): CommissionRecord
  patch(id: string, changes: Record<string, unknown>): CommissionRecord | undefined
  replace(id: string, record: CommissionRecord | Record<string, unknown>): CommissionRecord
}

export interface ImplementationContext {
  readonly kind: string
  readonly label: string
  readonly description: string
  readonly logger: Logger
  readonly workspaceRegistry?: unknown
  readonly sessionController?: unknown
  readonly approval?: unknown
  readonly workingDirectory?: unknown
  readonly jobs?: unknown
  readonly attachments?: unknown
  readonly fileUploads?: unknown
  readonly fs?: unknown
  readonly workspaces: unknown
  readonly sessions: unknown
  readonly permissions: unknown
  readonly models: unknown
  readonly commissions: Readonly<ImplementationCommissions>
  readonly commissionJobs: unknown
  readonly signals: {
    readonly commit: () => AbortSignal
    readonly turn: (exec: ToolExec) => AbortSignal
  }
  readonly files: unknown
  readonly records: unknown
  readonly observeCommissionSession: (sessionId: string) => Promise<{ archived: boolean; running: boolean; active: boolean; live: boolean }>
}

export interface OperationHelpers {
  createContext(): ImplementationContext
}

export type ImplementationOperation<K extends OperationName> = (
  request: OperationRequestMap[K],
  helpers: OperationHelpers,
) => Promise<OperationResultMap[K]> | OperationResultMap[K]

export type ImplementationDescriptor = {
  kind: string
  label?: string
  description?: string
} & { [K in OperationName]?: ImplementationOperation<K> }

export interface ImplementationMetadata {
  readonly kind: string
  readonly label: string
  readonly description: string
  readonly capabilities: readonly OperationName[]
}

export type BoundOperation<K extends OperationName> =
  (request: OperationRequestMap[K]) => Promise<OperationResultMap[K]> | OperationResultMap[K]

export type ImplementationEntry = {
  readonly kind: string
  readonly label: string
  readonly description: string
  readonly peers?: unknown
  readonly nodes?: unknown
} & { [K in OperationName]?: BoundOperation<K> } & { [key: string]: unknown }

export type ResolveResult<K extends OperationName> =
  | { entry: ImplementationEntry & Required<Pick<ImplementationEntry, K>>; error?: undefined }
  | { entry?: undefined; error: string }

export interface NodeSet {
  byId(id: string): RemoteNode | undefined
  configured(): RemoteNode[]
  reportWorkspaces?(node: RemoteNode): Promise<unknown>
  reconcile(node: RemoteNode, items: unknown): Promise<unknown>
  readonly statusPolicy?: unknown
  [key: string]: unknown
}

export interface RemoteNode {
  readonly id?: string
  readonly name?: string
  readonly url?: string
  [key: string]: unknown
}

export interface ImplementationRegistry {
  registerImplementation(descriptor: ImplementationDescriptor): () => void
  registerBuiltin(descriptor: ImplementationDescriptor, internal?: Record<string, unknown>): () => void
  get(kind: string | undefined): ImplementationEntry | undefined
  resolve<K extends OperationName>(kind: string | undefined, operation: K): ResolveResult<K>
  require<K extends OperationName>(kind: string | undefined, operation: K): ImplementationEntry & Required<Pick<ImplementationEntry, K>>
  byLabel(label: string | undefined): ImplementationEntry | undefined
  entriesFor<K extends OperationName>(operation: K): Array<ImplementationEntry & Required<Pick<ImplementationEntry, K>>>
  list(): readonly ImplementationMetadata[]
  onChange(listener: (change: { type: string; kind: string; label: string; [key: string]: unknown }) => void): () => void
  nodeSets(): Array<{ kind: string; nodeSet: NodeSet }>
  [key: string]: unknown
}

export interface FileProtocolExportRequest {
  readonly file: FileRef
  readonly source: FileSource
  readonly signal?: AbortSignal
  readonly target?: unknown
}

export interface FileProtocolPullRequest {
  readonly file: FileRef
  readonly location: FileLocation
  readonly signal?: AbortSignal
  readonly limits?: unknown
  readonly sameNode?: boolean
  readonly principalId?: string
  readonly peerId?: string
  readonly commissionId?: string
  readonly namespace?: string
}

export interface FileProtocolExportResult {
  extra: unknown
  bytes?: number
  sha256?: string
}

export interface FileProtocolPullResult {
  path?: string
  source?: FileSource
  extra?: unknown
}

export interface FileProtocolDescriptor {
  protocol: string
  label?: string
  description?: string
  scope?: 'local' | 'remote'
  export?: (request: FileProtocolExportRequest, helpers: OperationHelpers) => Promise<FileProtocolExportResult> | FileProtocolExportResult
  pull?: (request: FileProtocolPullRequest, helpers: OperationHelpers) => Promise<FileProtocolPullResult> | FileProtocolPullResult
}

export interface FileProtocolEntry extends FileProtocolDescriptor {
  readonly label: string
  readonly description: string
  readonly scope: 'local' | 'remote'
  [key: string]: unknown
}

export interface FileProtocolMetadata {
  readonly protocol: string
  readonly label: string
  readonly description: string
  readonly scope: 'local' | 'remote'
  readonly capabilities: readonly ('export' | 'pull')[]
}

export interface FileProtocolRegistry {
  registerFileProtocol(descriptor: FileProtocolDescriptor): () => void
  registerBuiltin(descriptor: FileProtocolDescriptor, internal?: Record<string, unknown>): () => void
  get(protocol: string): FileProtocolEntry | undefined
  resolve(protocol: string, operation: 'export' | 'pull'): { entry?: FileProtocolEntry; error?: string }
  require(protocol: string, operation: 'export' | 'pull'): FileProtocolEntry
  list(): readonly FileProtocolMetadata[]
  [key: string]: unknown
}

export interface SessionGuildService {
  readonly apiVersion: 1
  registerImplementation(descriptor: ImplementationDescriptor): () => void
  listImplementations(): readonly ImplementationMetadata[]
  registerFileProtocol?(descriptor: FileProtocolDescriptor): () => void
  listFileProtocols?(): readonly FileProtocolMetadata[]
  [key: string]: unknown
}

export interface GuildRuntime {
  settings: NormalizedConfig
  logger: Logger
  workspaceRegistry?: unknown
  sessionController?: unknown
  approval?: unknown
  workingDirectory?: unknown
  jobs?: unknown
  attachments?: unknown
  fileUploads?: unknown
  fs?: unknown
  webServer?: unknown
  workspaces: unknown
  sessions: unknown
  permissions: unknown
  models: unknown
  cache: unknown
  blobs?: unknown
  identity?: unknown
  ledger?: unknown
  auth?: unknown
  policy?: unknown
  fileProtocols?: FileProtocolRegistry
  commissionJobs?: unknown
  inbox?: unknown
  serverControl?: unknown
  observeCommissionSession?: (sessionId: string) => Promise<{ archived: boolean; running: boolean; active: boolean; live: boolean }>
  implementations?: ImplementationRegistry
  [key: string]: unknown
}

export interface NormalizedTarget {
  kind?: 'direct' | 'server'
  id: string
  name: string
  url?: string
  publicKey?: string
  publicKeyFile?: string
  path?: string
  paths?: unknown
  pollIntervalMs?: number
  timeoutMs?: number
  connectTimeoutMs?: number
  idleTimeoutMs?: number
  reconnectMinMs?: number
  reconnectMaxMs?: number
  autoConnect?: boolean
  insecure?: boolean
  caFile?: string
  [key: string]: unknown
}

export interface AllowedWorkspace {
  id?: string
  description?: string
  descriptionUpdatedAt?: string
  [key: string]: unknown
}

export interface ReceiverListen {
  host?: string
  port: number
  tls?: {
    certFile: string
    keyFile: string
  }
}

export interface ReceiverSettings {
  enabled: boolean
  trustedNodes?: Array<{ id: string; name: string; publicKey?: string; publicKeyFile?: string; [key: string]: unknown }>
  nodeId?: string
  nodeName?: string
  description?: string
  privateKeyFile?: string
  path?: string
  paths?: Readonly<Record<string, string>>
  listen?: ReceiverListen
  allowedWorkspaces?: AllowedWorkspace[]
  maxBodyBytes?: number
  maxArtifacts?: number
  maxFileBytes?: number
  maxFilesPerSet?: number
  maxFileSetBytes?: number
  fileTimeoutMs?: number
  maxBlobBytesPerCommission?: number
  maxBlobBytesTotal?: number
  acceptFiles?: boolean
  blobDir?: string
  tempDir?: string
  ledgerTtlMs?: number
  ledgerFile?: string
  [key: string]: unknown
}

export interface NormalizedConfig {
  defaultPermissionPreset?: string | null
  titleMaxBytes?: number
  reportDelivery?: 'auto' | 'job' | 'prompt'
  requireApproval?: boolean
  approveAppend?: boolean
  auth?: 'ed25519' | 'rsa' | null
  remote?: NormalizedTarget[]
  pollIntervalMs?: number
  guildServer?: NormalizedTarget[]
  receiver: ReceiverSettings
  configErrors?: string[]
  remoteErrors?: string[]
  guildServerErrors?: string[]
  receiverErrors?: string[]
  [key: string]: unknown
}

export interface RemoteInfo {
  role?: 'client' | 'agent'
  node?: string
  nodeId?: string
  nodeName?: string
  url?: string
  commissionId?: string
  server?: string
  namespace?: string
  client?: {
    nodeId?: string
    nodeName?: string
    id?: string
    description?: string
    sessionId?: string
    title?: string
    [key: string]: unknown
  }
  guild?: {
    nodeId?: string
    nodeName?: string
    description?: string
    publicKey?: string
    fingerprint?: string
    [key: string]: unknown
  }
  [key: string]: unknown
}

export interface RemoteRuntime {
  running?: boolean
  active?: boolean
  archived?: boolean
  checkedAt?: number
  [key: string]: unknown
}

export interface RemoteReportExtension {
  round?: number
  result: string
}

export interface RemoteExtra {
  remote?: RemoteInfo
  group?: string
  access?: string
  routing?: { reason: string; source: 'user_selected' | 'model_inferred' }
  runtime?: RemoteRuntime
  report?: RemoteReportExtension
  [key: string]: unknown
}

export interface ToolRenderResult {
  isError?: boolean
  value?: unknown
  content?: readonly GuildContentBlock[]
  [key: string]: unknown
}

export interface GuildToolExec extends ToolExec {
  arguments?: unknown
}

export interface GuildToolDefinition {
  readonly name: string
  readonly description: string
  readonly parameters: JsonSchema
  readonly output: {
    readonly schema: JsonSchema
    readonly render: (args: unknown, value: unknown) => GuildContentBlock[]
  }
  projectContent?(exec: GuildToolExec, result: ToolRenderResult): GuildContentBlock[] | undefined
  execute(args: unknown, exec: ToolExec): Promise<unknown> | unknown
  [key: string]: unknown
}

export interface RemoteStatusPayload {
  ok?: boolean
  commissionId?: string
  commissionSessionId?: string
  status?: string
  outcome?: string
  round?: unknown
  reportSeq?: unknown
  acceptance?: unknown
  question?: unknown
  summary?: unknown
  suggestedWorkspace?: unknown
  workspaceDescriptionUpdatedAt?: unknown
  artifacts?: unknown
  files?: unknown
  group?: unknown
  access?: unknown
  running?: unknown
  active?: unknown
  archived?: unknown
  checkedAt?: number
  extra?: RemoteExtra
  code?: string
  error?: string
  [key: string]: unknown
}
