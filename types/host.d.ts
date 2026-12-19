/**
 * Minimal host-service contracts used by the plugin. Services are probed with
 * `ctx.get(...)` and may be absent on a reduced deployment, so every runtime
 * consumer treats them as optional.
 */

export interface Logger {
  info?(message: string): void
  warn?(message: string): void
  error?(message: string): void
  debug?(message: string): void
}

export interface SessionHeader {
  cwd?: string
  [key: string]: unknown
}

export interface SessionLike {
  id?: string
  header?: SessionHeader
  inheritedEventCount?: number
  deriveMessages?(): DerivedMessage[]
  append?(type: string, payload?: unknown): unknown
  [key: string]: unknown
}

export interface DerivedMessage {
  role?: string
  content?: ContentBlock[]
  toolCallId?: string
  source?: { rpcId?: string; [key: string]: unknown }
  [key: string]: unknown
}

export interface AttachmentRef {
  attachmentId?: string
  name?: string
  bytes?: number
  [key: string]: unknown
}

export interface TextContentBlock {
  type: 'text'
  text: string
  [key: string]: unknown
}

export interface FileContentBlock {
  type: 'file'
  attachment?: AttachmentRef
  receiptId?: string
  [key: string]: unknown
}

export type ContentBlock = TextContentBlock | FileContentBlock | { type: string; [key: string]: unknown }

export interface ModelSelection {
  provider: string
  model: string
  reasoningEffort?: string
}

export interface AgentLike {
  session?: SessionLike & { id?: string }
  model?: {
    select(selection: ModelSelection): unknown
    [key: string]: unknown
  }
  [key: string]: unknown
}

export interface ToolExec {
  callId?: string
  rootCallId?: string
  arguments?: unknown
  agent?: AgentLike
  signal?: AbortSignal
  [key: string]: unknown
}

export interface WorkspaceDescriptor {
  id?: string
  title?: string
  path?: string
  routingId?: string
  current?: boolean
  [key: string]: unknown
}

export interface WorkspaceRegistryService {
  list?(): WorkspaceDescriptor[]
  archivedSessionIds?: readonly string[]
  archiveSession?(sessionId: string, options?: { stopActivity?: boolean }): unknown
  unarchiveSession?(sessionId: string): unknown
  [key: string]: unknown
}

export interface SessionControllerService {
  state?(input: { sessionId: string }, signal?: AbortSignal): Promise<{ running?: boolean; active?: boolean; [key: string]: unknown } | undefined>
  prompt?(input: Record<string, unknown>, signal?: AbortSignal): Promise<unknown>
  cancel?(input: Record<string, unknown>): unknown
  modelCatalog?(): unknown
  selectModel?(input: Record<string, unknown>): Promise<unknown>
  [key: string]: unknown
}

export interface PermissionPresetsService {
  catalog?(): { defaultOptions?: unknown; options?: unknown }
  resolve?(value: unknown): { sandbox?: string; approval?: string; [key: string]: unknown }
  current?(session: unknown): unknown
  set?(session: unknown, name: string): unknown
  [key: string]: unknown
}

export interface ApprovalService {
  overrideOf?(session: unknown): unknown
  request?(input: Record<string, unknown>): Promise<string>
  [key: string]: unknown
}

export interface WorkingDirectoryService {
  get?(session: unknown): string | undefined
  [key: string]: unknown
}

export interface SandboxPolicyService {
  resolve?(input: { session?: unknown }): { mode?: string; [key: string]: unknown } | undefined
  [key: string]: unknown
}

export interface SessionTitleService {
  get?(session: unknown): { title?: string } | undefined
  rename?(session: unknown, title: string): unknown
  [key: string]: unknown
}

export interface SessionsService {
  get?(sessionId: string): SessionLike | undefined
  [key: string]: unknown
}

export interface AgentsService {
  get?(sessionId: string): AgentLike | undefined
  [key: string]: unknown
}

export interface JobsService {
  start?(input: Record<string, unknown>): string
  get?(jobId: string, ownerSessionId?: string): { status?: string; [key: string]: unknown } | undefined
  [key: string]: unknown
}

export interface LlmService {
  resolveCallConfig?(input: Record<string, unknown>): Promise<unknown>
  [key: string]: unknown
}

export interface AttachmentsService {
  fileHostPath?(ref: unknown): string | undefined
  readFileStream?(ref: unknown, signal?: AbortSignal): Promise<AsyncIterable<Uint8Array>> | AsyncIterable<Uint8Array>
  [key: string]: unknown
}

export interface FileUploadsService {
  uploadStream?(input: Record<string, unknown>): Promise<{ receiptId?: string; file?: { name?: string; bytes?: number; attachmentId?: string }; [key: string]: unknown }>
  [key: string]: unknown
}

export interface FsService {
  resolve?(path: string, options?: { signal?: AbortSignal }): Promise<unknown>
  stat?(target: unknown, signal?: AbortSignal): Promise<{ type?: string; size?: number; [key: string]: unknown } | undefined>
  readByteRange?(target: unknown, range: { offset: number; length: number }, signal?: AbortSignal): Promise<Uint8Array>
  [key: string]: unknown
}

export interface WebServerService {
  [key: string]: unknown
}

export interface SkillsService {
  registerProvider?(provider: unknown): unknown
  [key: string]: unknown
}

export interface HostServices {
  workspaceRegistry?: WorkspaceRegistryService
  sessionController?: SessionControllerService
  permissionPresets?: PermissionPresetsService
  approval?: ApprovalService
  workingDirectory?: WorkingDirectoryService
  sandboxPolicy?: SandboxPolicyService
  sessionTitle?: SessionTitleService
  sessions?: SessionsService
  agents?: AgentsService
  jobs?: JobsService
  llm?: LlmService
  attachments?: AttachmentsService
  fileUploads?: FileUploadsService
  fs?: FsService
  webServer?: WebServerService
  skills?: SkillsService
  [key: string]: unknown
}

export interface HostContext {
  logger: Logger
  get<K extends keyof HostServices>(name: K): HostServices[K] | undefined
  get<T = unknown>(name: string): T | undefined
  effect(callback: () => void | (() => void)): () => void
  on(event: string, listener: (...args: unknown[]) => unknown): () => void
  inject(names: readonly string[], callback: (ctx: HostContext) => void): void
  provide(name: string, value: unknown): void
  tools?: { register?(definition: unknown): unknown; [key: string]: unknown }
  skills?: SkillsService
  sessionGuild?: import('./domain.js').SessionGuildService
  [key: string]: unknown
}
