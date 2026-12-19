/**
 * TypeScript contract for one remote implementation's status-application
 * policy. The runtime validator stays in `status-policy.js`; this declaration
 * gives editors and type-checkers the same interface without adding a build
 * step or runtime dependency.
 */

/** File reference carried by a policy record; structural subset of the shared FileRef. */
export interface StatusPolicyFileRef {
  name: string
  bytes?: number
  sha256?: string
  location: { protocol: string; extra?: unknown }
}

/** Minimal node shape visible to a policy. */
export interface StatusPolicyNode {
  id: string
  name?: string
  [key: string]: unknown
}

/** Minimal commission record shape visible to a policy. */
export interface StatusPolicyRecord {
  id: string
  round?: number
  pendingFiles?: StatusPolicyFileRef[]
  pendingFilesRound?: number
  [key: string]: unknown
}

/** Minimal cache shape used to remember pending files. */
export interface StatusPolicyCache {
  patch(id: string, changes: Record<string, unknown>): unknown
  [key: string]: unknown
}

/**
 * One remote implementation's policy for applying a report status.
 *
 * `applyRemoteStatus` is implementation-agnostic; p2p and guild-server each
 * provide an implementation of this interface through `statusPolicy.define`.
 */
export interface StatusPolicy {
  /** Descriptors remembered from an earlier report whose pull failed. */
  rememberedFiles(input: {
    record: StatusPolicyRecord
    round: number
  }): StatusPolicyFileRef[]

  /** Persist file descriptors from a report status. */
  rememberFiles(input: {
    cache: StatusPolicyCache
    record: StatusPolicyRecord
    files: StatusPolicyFileRef[]
    round: number
  }): void

  /** Record fields cleared when a terminal state settles. */
  clearedPendingFields(): Record<string, undefined>

  /** Extra fields for one file pull request. */
  fileRequest(input: {
    node: StatusPolicyNode
    record: StatusPolicyRecord
    round: number
  }): Record<string, unknown>

  /** Whether a failed pull may succeed on a later identical request. */
  isRetryableFileError(error: unknown): boolean

  /** Note/side effects and the error to propagate for a retryable failure. */
  onRetryableFileError(input: {
    error: unknown
    cache: StatusPolicyCache
    record: StatusPolicyRecord
    node: StatusPolicyNode
    round: number
    baseResult: string
    baseExtra: Record<string, unknown>
  }): unknown
}

/** Runtime helper exported by `lib/shared/status-policy.js`. */
export const statusPolicy: {
  readonly METHODS: readonly (keyof StatusPolicy)[]
  define(implementation: StatusPolicy): Readonly<StatusPolicy>
  is(value: unknown): value is StatusPolicy
  require(value: unknown): StatusPolicy
}
