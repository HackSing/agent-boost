import assert from 'node:assert/strict'
import childProcess from 'node:child_process'
import {syncBuiltinESMExports} from 'node:module'
import {mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {test} from 'node:test'
import {fileURLToPath} from 'node:url'
import {collectDocs} from '../docs.mjs'

async function project(t, harness = true) {
  const root = await mkdtemp(join(tmpdir(), 'docs-test-'))
  t.after(() => rm(root, {recursive: true, force: true}))
  const target = join(root, 'project')
  await mkdir(join(target, 'docs/plans'), {recursive: true})
  await writeFile(join(target, 'docs/INDEX.md'), '# Index')
  if (harness) {
    await mkdir(join(target, '.docs-harness'))
    await writeFile(join(target, '.docs-harness/config.json'),
      JSON.stringify({schema_version: 'docs-harness/project-config/v13', usage_log: {enabled: true}}))
  }
  return target
}

async function snapshot(root) {
  const entries = await readdir(root, {recursive: true, withFileTypes: true})
  return Promise.all(entries.map(async entry =>
    [entry.parentPath, entry.name, entry.isFile() && await readFile(join(entry.parentPath, entry.name))]))
}

test('reports real asset counts, warnings and bounded references without logging', async t => {
  const target = await project(t)
  await writeFile(join(target, 'AGENTS.md'), 'a'.repeat(24001))
  await writeFile(join(target, 'input.json'), JSON.stringify({
    schema_version: 'docs-harness/knowledge-input/v1', title: 'Test', summary: 'Summary',
    key_symbols: ['Alpha', 'Beta'],
    facts: [{id: 'alpha.fact', statement: 'Alpha PRIVATE', source_refs: ['AGENTS.md']}],
  }))
  const scripts = fileURLToPath(new URL('../../packages/docs-harness/scripts/', import.meta.url))
  childProcess.execFileSync('python3', ['-IBS', '-c', `
import sys, json, pathlib
sys.path.insert(0, sys.argv[1])
import harness
target = pathlib.Path(sys.argv[2])
from adr_assets import ADR_SPEC
from acceptance_assets import ACCEPTANCE_SPEC
for spec in (ADR_SPEC, ACCEPTANCE_SPEC):
    harness.apply_structure(target, spec)
harness.create_knowledge_asset(target, json.loads((target / 'input.json').read_text()),
                               'docs/knowledge/test.json', harness.utc_now())
`, scripts, target], {cwd: join(target, '..'), env: {HOME: join(target, '..'), PATH: '/usr/bin:/usr/local/bin'}})
  for (let i = 0; i < 8; i++)
    await writeFile(join(target, 'docs', i + '.md'), 'Alpha PRIVATE')
  await mkdir(join(target, 'node_modules/typescript'), {recursive: true})
  await writeFile(join(target, 'node_modules/typescript/index.js'), "require('fs').writeFileSync('ran','1')")
  await writeFile(join(target, 'sitecustomize.py'), "raise SystemExit(3)")
  await mkdir(join(target, 'scripts'))
  await writeFile(join(target, 'scripts/harness.py'), "raise SystemExit(4)")
  const before = await snapshot(target)
  const result = await collectDocs({target, query: 'Alpha'})
  assert.equal(result.assets.status, 'ok', JSON.stringify(result))
  assert.equal(result.assets.data.checked.knowledge, 1)
  assert.match(result.assets.warnings.join(' '), /AGENTS.md/)
  assert.match(result.assets.warnings.join(' '), /Structure skipped/)
  assert.equal(result.knowledge.exitCode, 0)
  assert.equal(result.knowledge.data.refs[0], 'docs/knowledge/test.json')
  assert.equal(result.knowledge.data.refs.length, 5)
  assert.equal(result.knowledge.truncated, false)
  assert.ok(result.knowledge.warnings.includes('knowledge_limited'))
  assert.ok(result.knowledge.data.omitted > 0)
  assert.doesNotMatch(JSON.stringify(result), /PRIVATE/)
  assert.deepEqual(await snapshot(target), before)
})

test('failed governance retains exit code and does not suppress query', async t => {
  const target = await project(t)
  await rm(join(target, 'docs/INDEX.md'))
  await writeFile(join(target, 'docs/topic.md'), '# Heading\nNeedle PRIVATE')
  const {assets, knowledge} = await collectDocs({target, query: 'Needle'})
  assert.equal(assets.status, 'error')
  assert.equal(assets.exitCode, 1)
  assert.ok(assets.data.failureCount > 0)
  assert.deepEqual(knowledge.data.refs, ['docs/topic.md:2'])
})

test('non-Harness, absent query and missing Python degrade independently', async t => {
  const plain = await project(t, false)
  assert.equal((await collectDocs({target: plain, query: 'q'})).assets.reason, 'not_harness')
  const target = await project(t)
  const path = process.env.PATH
  t.after(() => { process.env.PATH = path })
  process.env.PATH = target
  await writeFile(join(target, 'python3'), '#!/bin/sh\nexit 12', {mode: 0o755})
  const {assets, knowledge} = await collectDocs({target})
  assert.equal(assets.status, 'unavailable')
  assert.equal(knowledge.status, 'skipped')
})

test('rejects linked config and docs, caps output and times out', async t => {
  const target = await project(t)
  assert.equal((await collectDocs({target, timeoutMs: 1})).assets.status, 'timeout')
  const limited = (await collectDocs({target, maxBytes: 12})).assets
  assert.equal(limited.truncated, true)
  assert.equal(limited.status, 'error')
  await rm(join(target, 'docs'), {recursive: true})
  await symlink('..', join(target, 'docs'))
  assert.equal((await collectDocs({target, query: 'q'})).knowledge.reason, 'unsafe_access')
  await rm(join(target, '.docs-harness/config.json'))
  await symlink('..', join(target, '.docs-harness/config.json'))
  assert.equal((await collectDocs({target})).assets.reason, 'unsafe_config')
})

test('malformed output does not leak or hide process exit', async t => {
  const target = await project(t)
  const mock = t.mock.method(childProcess, 'execFile', (_, args, opts, done) => {
    queueMicrotask(() => done({code: 7}, 'PRIVATE {', 'PRIVATE'))
    return {stdin: {on() {}, end() {}}}
  })
  syncBuiltinESMExports()
  t.after(() => { mock.mock.restore(); syncBuiltinESMExports() })
  const {assets} = await collectDocs({target})
  assert.equal(assets.exitCode, 7)
  assert.equal(assets.status, 'invalid_json')
  assert.doesNotMatch(JSON.stringify(assets), /PRIVATE/)
})

test('credential-like filenames and document text stay out of the result', async t => {
  const target = await project(t)
  await writeFile(join(target, 'docs/sk-PRIVATE.md'), 'needle PRIVATE')
  const {knowledge} = await collectDocs({target, query: 'needle'})
  assert.equal(knowledge.exitCode, 0)
  assert.equal(knowledge.truncated, false)
  assert.ok(knowledge.warnings.includes('knowledge_refs_redacted'))
  assert.equal(knowledge.data.omitted, 1)
  assert.deepEqual(knowledge.data.refs, [])
  assert.doesNotMatch(JSON.stringify(knowledge), /PRIVATE/)
})
