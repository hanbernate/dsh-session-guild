/**
 * Bundled guild skills: packaged frontmatter, provider discovery/loading, and
 * the registration path that makes installing the plugin install the guidance.
 */
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile, mkdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { test } from 'node:test'
import { skills as skillsModule } from '../lib/runtime/skills.js'

const PACKAGED_ROOT = new URL('../skills/', import.meta.url)

/** Read one packaged skill file without going through the provider. */
async function packagedSkill(name) {
  const path = fileURLToPath(new URL(`${name}/SKILL.md`, PACKAGED_ROOT))
  return { path, raw: await readFile(path, 'utf8') }
}

/** A minimal stand-in for the `skills` registry: records provider creation. */
function fakeSkills() {
  const created = []
  const disposed = []
  return {
    created,
    disposed,
    registerProvider(create) {
      const control = { signal: new AbortController().signal, invalidate: () => created.push({ invalidated: true }) }
      created.push({ provider: create(control) })
      return () => disposed.push(true)
    },
  }
}

test('every packaged skill has valid frontmatter and a routing-sized description', async () => {
  for (const name of skillsModule.BUNDLED_SKILL_NAMES) {
    const { path, raw } = await packagedSkill(name)
    const parsed = skillsModule.parseSkillFile(raw, path)
    assert.equal(parsed.name, name, `${name}: the frontmatter name matches its directory`)
    assert.ok(parsed.description.length > 0, `${name}: description is required`)
    // The catalog renders one line per skill for every session; keep it short.
    assert.ok(parsed.description.length <= 300, `${name}: description is ${parsed.description.length} chars, cap 300`)
    assert.equal(typeof parsed.whenToUse, 'string', `${name}: whenToUse gives the catalog a trigger`)
    assert.ok(parsed.content.length > 500, `${name}: the body carries the actual guidance`)
  }
})

test('each skill names the tools it coordinates so bodies cannot drift from the toolset', async () => {
  const { raw } = await packagedSkill('guild-workflow')
  for (const tool of ['guild_publish_commission', 'guild_collect', 'guild_append', 'guild_resume', 'guild_report']) {
    assert.match(raw, new RegExp(tool), `guild-workflow mentions ${tool}`)
  }
  assert.match((await packagedSkill('guild-p2p')).raw, /guild_publish_commission/)
  assert.match((await packagedSkill('guild-server')).raw, /guild_publish_commission/)
  assert.match((await packagedSkill('guild-receive')).raw, /guild_report/)
  // The node × workspace correspondence is local policy: the skill has to say
  // where a machine overrides it, or the shipped default would be the only
  // possible rule.
  assert.match(
    (await packagedSkill('guild-receive')).raw,
    /\.dsh\/skills\/guild-receive/,
    'guild-receive explains how a machine overrides the node × workspace table',
  )
})

test('the provider lists every packaged skill as a bundled candidate', async () => {
  const provider = skillsModule.createSkillProvider()
  assert.equal(provider.name, 'session-guild')
  const candidates = await provider.list({})
  assert.deepEqual(candidates.map(candidate => candidate.name), [...skillsModule.BUNDLED_SKILL_NAMES])
  for (const candidate of candidates) {
    assert.equal(candidate.source, 'bundled')
    assert.equal(candidate.provider, 'session-guild')
    assert.equal(candidate.rank, 600)
    assert.deepEqual(candidate.invocation, { modelInvocable: true, userInvocable: true })
    assert.ok(candidate.path.endsWith('SKILL.md'))
    assert.equal(candidate.resourceBase.kind, 'directory')
  }
})

test('a loaded skill body excludes frontmatter and keeps its whenToUse', async () => {
  const provider = skillsModule.createSkillProvider()
  const candidate = (await provider.list({})).find(entry => entry.name === 'guild-receive')
  const skill = await provider.get(candidate)
  assert.equal(skill.name, 'guild-receive')
  assert.equal(skill.source, 'bundled')
  assert.ok(skill.whenToUse.length > 0)
  assert.ok(!skill.content.startsWith('---'), 'the body is delivered without the frontmatter block')
  assert.match(skill.content, /guild_report/)
})

test('an invalid skill is omitted with one warning and never breaks the catalog', async t => {
  const root = await mkdtemp(join(tmpdir(), 'guild-skills-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  await mkdir(join(root, 'good'))
  await writeFile(join(root, 'good', 'SKILL.md'), '---\nname: good\ndescription: Works.\n---\n\nBody.\n')
  await mkdir(join(root, 'broken'))
  await writeFile(join(root, 'broken', 'SKILL.md'), '---\nname: broken\n---\n\nNo description.\n')

  const warnings = []
  const invalidations = []
  const provider = skillsModule.createSkillProvider({
    root: pathToFileURL(`${root}/`),
    names: ['good', 'broken'],
    logger: { warn: message => warnings.push(message) },
    invalidate: () => invalidations.push(true),
  })

  const candidates = await provider.list({})
  assert.deepEqual(candidates.map(candidate => candidate.name), ['good'])
  assert.equal(warnings.length, 1)
  assert.match(warnings[0], /skill "broken" 不可用/)

  const broken = { name: 'broken', locator: { name: 'broken' } }
  assert.equal(await provider.get(broken), undefined)
  assert.equal(invalidations.length, 1, 'a failed load asks the registry to re-collect')
})

test('the frontmatter parser rejects unknown keys, repeated keys, and missing values', () => {
  assert.throws(() => skillsModule.parseSkillFile('---\nname: x\ndescription: y\nunknown: z\n---\nbody', 'x.md'), /包含不支持的 frontmatter 键 "unknown"/)
  assert.throws(() => skillsModule.parseSkillFile('---\nname: a\nname: b\ndescription: y\n---\nbody', 'x.md'), /重复了 frontmatter 键 "name"/)
  assert.throws(() => skillsModule.parseSkillFile('---\nname:\ndescription: y\n---\nbody', 'x.md'), /frontmatter 键 "name" 值为空/)
  assert.throws(() => skillsModule.parseSkillFile('no frontmatter', 'x.md'), /缺少 YAML frontmatter/)
  assert.throws(() => skillsModule.parseSkillFile('---\nname: x\ndescription: y\n---\n', 'x.md'), /的正文为空/)
})

test('registration soft-fails without the skills service and warns once', () => {
  const warnings = []
  const dispose = skillsModule.registerGuildSkills({ logger: { warn: message => warnings.push(message) } })
  assert.equal(typeof dispose, 'function')
  assert.equal(warnings.length, 1)
  assert.match(warnings[0], /skills 服务不可用/)
})

test('registerGuildSkills registers one provider through the scoped service', () => {
  const skills = fakeSkills()
  const scope = { get: name => (name === 'skills' ? skills : undefined) }
  const dispose = skillsModule.registerGuildSkills(scope)
  assert.equal(skills.created.length, 1)
  assert.equal(skills.created[0].provider.name, 'session-guild')
  dispose()
  assert.equal(skills.disposed.length, 1)
})

test('mountGuildSkills waits for the skills service instead of requiring it at load', () => {
  const injected = []
  const ctx = { logger: { warn() {} }, inject: (deps, callback) => injected.push({ deps, callback }) }
  skillsModule.mountGuildSkills(ctx)
  assert.equal(injected.length, 1)
  assert.deepEqual(injected[0].deps, ['skills'])

  const skills = fakeSkills()
  injected[0].callback({ get: name => (name === 'skills' ? skills : undefined) })
  assert.equal(skills.created.length, 1, 'the provider is registered once the service appears')
})

test('mountGuildSkills falls back to direct registration without ctx.inject', () => {
  const skills = fakeSkills()
  skillsModule.mountGuildSkills({ logger: { warn() {} }, get: name => (name === 'skills' ? skills : undefined) })
  assert.equal(skills.created.length, 1)
})
