/**
 * Bundled skills for dsh-session-guild.
 *
 * The plugin ships its guidance inside the package instead of asking the user to
 * copy a skill into a skills directory: `apply()` registers this provider on
 * `ctx.skills`, so installing or enabling the plugin installs the skills, and
 * disabling it removes them again. A profile that composes no skill registry
 * keeps working — the provider is never registered and only a warning is logged.
 *
 * Four skills, one concern each:
 * - `guild-workflow`: how the tools fit together (publish → report → collect →
 *   append → resume). Per-tool contracts stay in the tool descriptions.
 * - `guild-p2p`: direct plugin↔plugin pairing (`remote[]` + `receiver`),
 *   identity keys, endpoint paths, verification, and troubleshooting.
 * - `guild-server`: Guild Server setup (`guildServer[]`), receiver push role,
 *   server workspace/file cache, verification, and troubleshooting.
 * - `guild-receive`: acceptance policy on the machine a remote commission arrives on.
 *
 * @module dsh-session-guild/lib/runtime/skills
 */

import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'

/** Parsed frontmatter plus body of one packaged skill file. */
/** @typedef {ReturnType<typeof parseSkillFile>} ParsedSkill */

/** Packaged skills root; every entry is `<root>/<name>/SKILL.md`. */
const SKILLS_ROOT = new URL('../../skills/', import.meta.url)

/** Provider name in the `ctx.skills` registry; unique within the profile layer. */
const PROVIDER_NAME = 'session-guild'

/**
 * Matches `BUNDLED_SKILL_RANK` in `@deepseek-ai/dsh-skill`. It is a literal
 * because the plugin stays dependency free; rank only orders duplicate names
 * inside one registry layer, and these names are unique to the plugin.
 */
const SKILL_RANK = 600

/** Shipped skills, in catalog order. */
const SKILL_NAMES = Object.freeze(['guild-workflow', 'guild-p2p', 'guild-server', 'guild-receive'])

/** Frontmatter keys this provider understands; each is a single line. */
const FRONTMATTER_KEYS = new Set(['name', 'description', 'whenToUse'])

const INVOCATION = Object.freeze({ modelInvocable: true, userInvocable: true })

/** Absolute path of one packaged skill file. */
function skillPath(root, name) {
  return fileURLToPath(new URL(`${name}/SKILL.md`, root))
}

/** Directory holding one packaged skill, used as its `resourceBase`. */
function skillDirectory(root, name) {
  return fileURLToPath(new URL(`${name}/`, root))
}

/**
 * Parse the YAML frontmatter subset the packaged skills use.
 *
 * Only `name`, `description`, and `whenToUse` are accepted, each on one line.
 * Rejecting anything else keeps the files honest: a typo or an unsupported
 * construct fails loudly at load time instead of silently dropping guidance.
 * @param {string} raw - File contents.
 * @param {string} path - Absolute path, for messages.
 * @returns {{ name: string, description: string, whenToUse?: string, content: string }}
 */
function parseSkillFile(raw, path) {
  const match = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/u.exec(raw)
  if (match === null) throw new Error(`${path} 缺少 YAML frontmatter`)
  const fields = {}
  for (const line of match[1].split(/\r?\n/u)) {
    const text = line.trim()
    if (text === '' || text.startsWith('#')) continue
    const separator = text.indexOf(':')
    if (separator <= 0) throw new Error(`${path} 的 frontmatter 行无法解析：${line}`)
    const key = text.slice(0, separator).trim()
    if (!FRONTMATTER_KEYS.has(key)) throw new Error(`${path} 包含不支持的 frontmatter 键 "${key}"`)
    if (Object.hasOwn(fields, key)) throw new Error(`${path} 重复了 frontmatter 键 "${key}"`)
    const value = text.slice(separator + 1).trim()
    if (value === '') throw new Error(`${path} 的 frontmatter 键 "${key}" 值为空`)
    fields[key] = value
  }
  if (typeof fields.name !== 'string') throw new Error(`${path} 缺少必需的 frontmatter name`)
  if (typeof fields.description !== 'string') throw new Error(`${path} 缺少必需的 frontmatter description`)
  const content = raw.slice(match[0].length).trim()
  if (content === '') throw new Error(`${path} 的正文为空`)
  return {
    name: fields.name,
    description: fields.description,
    ...(typeof fields.whenToUse === 'string' ? { whenToUse: fields.whenToUse } : {}),
    content,
  }
}

/**
 * Build the skill provider for one registry registration.
 *
 * Files are read during discovery and again on load, so editing a packaged
 * skill in place shows up on the next catalog refresh without a restart. A
 * missing or invalid file omits that skill and logs one warning per distinct
 * failure; a load failure asks the registry to re-collect.
 * @param {{
 *   root?: URL,
 *   names?: readonly string[],
 *   logger?: { warn?: (message: string) => void },
 *   invalidate?: () => void,
 * }} [options]
 * @returns {import('@deepseek-ai/dsh-skill').SkillProvider}
 */
function createSkillProvider({
  root = SKILLS_ROOT,
  names = SKILL_NAMES,
  logger,
  invalidate,
} = {}) {
  /**
   * One warning per distinct failure keeps a broken package from spamming the log.
   * @type {Map<string, string>}
   */
  const reported = new Map()

  /**
   * Read and parse one packaged skill.
   * @param {string} name - packaged skill name.
   * @param {AbortSignal | undefined} signal - abort signal for the read.
   * @returns {Promise<{ kind: 'loaded', path: string, parsed: ParsedSkill } | { kind: 'failed' }>}
   */
  async function readSkill(name, signal) {
    signal?.throwIfAborted()
    const path = skillPath(root, name)
    let raw
    try {
      raw = await readFile(path, { encoding: 'utf8', signal })
    } catch (error) {
      if (signal?.aborted === true) throw error
      return fail(name, error)
    }
    try {
      return { kind: 'loaded', path, parsed: parseSkillFile(raw, path) }
    } catch (error) {
      return fail(name, error)
    }
  }

  /**
   * Record one load failure once and return the failed read result.
   * @param {string} name - packaged skill name.
   * @param {unknown} error - failure cause.
   * @returns {{ kind: 'failed' }}
   */
  function fail(name, error) {
    const message = String(error)
    if (reported.get(name) !== message) {
      reported.set(name, message)
      logger?.warn?.(`session-guild: skill "${name}" 不可用：${message}`)
    }
    return { kind: 'failed' }
  }

  /**
   * @param {string} name - packaged skill name.
   * @param {string} path - absolute SKILL.md path.
   * @param {ParsedSkill} parsed - parsed frontmatter and body.
   * @returns {import('@deepseek-ai/dsh-skill').SkillCandidate}
   */
  function candidate(name, path, parsed) {
    return {
      name: parsed.name,
      description: parsed.description,
      ...(parsed.whenToUse === undefined ? {} : { whenToUse: parsed.whenToUse }),
      invocation: INVOCATION,
      provider: PROVIDER_NAME,
      source: 'bundled',
      rank: SKILL_RANK,
      path,
      resourceBase: { kind: 'directory', path: skillDirectory(root, name) },
      locator: { name },
    }
  }

  return {
    name: PROVIDER_NAME,

    async list(options = {}) {
      const loaded = await Promise.all(names.map(async name => ({ name, read: await readSkill(name, options.signal) })))
      const candidates = []
      for (const { name, read } of loaded) {
        if (read.kind !== 'loaded') continue
        candidates.push(candidate(name, read.path, read.parsed))
      }
      return candidates
    },

    async get(candidate) {
      const name = candidate?.locator?.name
      if (typeof name !== 'string') return undefined
      const read = await readSkill(name, undefined)
      if (read.kind !== 'loaded') {
        invalidate?.()
        return undefined
      }
      const directory = skillDirectory(root, name)
      return {
        name: read.parsed.name,
        description: read.parsed.description,
        ...(read.parsed.whenToUse === undefined ? {} : { whenToUse: read.parsed.whenToUse }),
        invocation: INVOCATION,
        provider: PROVIDER_NAME,
        source: 'bundled',
        path: read.path,
        resourceBase: { kind: 'directory', path: directory },
        content: read.parsed.content,
      }
    },
  }
}

/**
 * Register the provider on the `skills` service of one context.
 *
 * The caller's context decides the registry layer: a profile-level plugin
 * registers into the global layer, which every preset's agent reads. Registration
 * is soft — a deployment without the skill registry, or with an older one that
 * has no `registerProvider`, only logs a warning.
 * @param {object} scope - Context that may carry the `skills` service.
 * @param {{ logger?: object }} [options]
 * @returns {() => void} Disposer; a no-op when nothing was registered.
 */
function registerGuildSkills(scope, { logger } = {}) {
  const skills = scope?.skills ?? scope?.get?.('skills')
  const warn = logger?.warn?.bind(logger) ?? scope?.logger?.warn?.bind(scope.logger)
  if (skills === undefined || typeof skills.registerProvider !== 'function') {
    warn?.('session-guild: skills 服务不可用；未注册内置 guild skills')
    return () => {}
  }
  return skills.registerProvider(control => createSkillProvider({
    logger: logger ?? scope.logger,
    invalidate: control?.invalidate,
  }))
}

/**
 * Wait for the skill registry (it may mount after this plugin) and register.
 *
 * `ctx.inject` keeps the plugin loadable without the service: the callback runs
 * only when `skills` is available, so a headless or minimal profile degrades to
 * "no skills" instead of failing the plugin.
 * @param {object} ctx - Host plugin context.
 */
function mountGuildSkills(ctx) {
  const logger = ctx?.logger
  if (typeof ctx.inject === 'function') {
    ctx.inject(['skills'], scope => registerGuildSkills(scope, { logger }))
    return
  }
  registerGuildSkills(ctx, { logger })
}

/** Exposed for tests: the packaged skill names, in catalog order. */
const BUNDLED_SKILL_NAMES = SKILL_NAMES

export const skills = Object.freeze({
  parseSkillFile,
  createSkillProvider,
  registerGuildSkills,
  mountGuildSkills,
  BUNDLED_SKILL_NAMES,
})
