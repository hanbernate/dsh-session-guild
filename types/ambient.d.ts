/**
 * Minimal ambient declarations for host packages the plugin uses only in JSDoc.
 *
 * Keeping these local avoids pinning the zero-runtime-dependency plugin to a
 * particular DSH release just to type-check. `Context` stays open-ended so the
 * plugin's soft `ctx.get(...)` lookups keep their deployed fallback behavior.
 */

declare module '@deepseek-ai/cordis' {
  export interface Logger {
    info?(message: string): void
    warn?(message: string): void
    error?(message: string): void
    debug?(message: string): void
    [key: string]: unknown
  }

  export interface Context {
    logger: Logger
    get<T = any>(name: string): T | undefined
    effect(callback: () => void | (() => void)): () => void
    on(event: string, listener: (...args: any[]) => any): () => void
    inject(names: readonly string[], callback: (ctx: Context) => void): void
    provide(name: string, value: unknown): void
    [key: string]: any
  }
}

declare module '@deepseek-ai/dsh-skill' {
  export interface SkillProvider {
    register?(candidate: SkillCandidate): () => void
    [key: string]: any
  }

  export interface SkillCandidate {
    name?: string
    description?: string
    [key: string]: any
  }
}
