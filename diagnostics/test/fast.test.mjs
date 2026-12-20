import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { collectFast } from '../fast.mjs'

const built = fs.existsSync(new URL('../../packages/agent-fast/dist/agent-fast.mjs', import.meta.url))
function fixture(t) {
  const dir = fs.mkdtempSync(join(fs.realpathSync('/tmp'), 'fast-test-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const home = join(dir, 'home')
  const target = join(dir, 'target')
  fs.mkdirSync(join(home, '.codex'), { recursive: true })
  fs.mkdirSync(join(target, 'src'), { recursive: true })
  return { home, target, host: 'codex' }
}

function fingerprint(dir) {
  return fs.readdirSync(dir, { recursive: true }).sort().map(name => {
    const file = join(dir, name)
    const st = fs.lstatSync(file, { bigint: true })
    return [name, st.mode, st.mtimeNs, st.isFile() && fs.readFileSync(file, 'hex')]
  })
}

test('real Fast and doctor leave target, git and host unchanged', { skip: !built }, async t => {
  const options = fixture(t)
  const { target, home } = options
  const trap = join(target, 'git')
  fs.writeFileSync(trap, '#!/bin/sh\ntouch "' + home + '/executed"\n', { mode: 0o755 })
  fs.mkdirSync(join(target, '.git'))
  fs.writeFileSync(join(target, '.git/config'), '[core]\n fsmonitor = ' + trap + '\n')
  fs.writeFileSync(join(target, '.git/HEAD'), 'ref: refs/heads/SECRET')
  fs.writeFileSync(join(target, 'SECRET.js'), 'throw Error()')
  fs.writeFileSync(join(target, 'package.json'), JSON.stringify({ name: 'SECRET', scripts: { test: trap } }))
  fs.writeFileSync(join(home, '.codex/config.toml'), 'model = "SECRET"')
  fs.writeFileSync(join(home, '.codex/hooks.json'), JSON.stringify({ hooks: {
    SessionStart: [{ hooks: [{ type: 'command', command: trap }] }]
  } }))
  const before = [fingerprint(target), fingerprint(home)]
  const result = await collectFast(options)
  assert.equal(result.snapshot.status, 'ok')
  assert.equal(result.snapshot.data.cacheHit, false)
  assert.match(result.snapshot.data.markdown, /agent-fast startup snapshot.*\n[\s\S]*package.json/)
  assert.ok(result.snapshot.warnings.includes('git_disabled'))
  assert.equal(result.host.status, 'ok')
  assert.deepEqual(result.host.data.configuration.map(c => c.present), [true, true])
  assert.equal(result.host.data.trust, 'unverified')
  assert.doesNotMatch(JSON.stringify(result), /SECRET|fast-test-|fast-diagnostics-/)
  assert.deepEqual([fingerprint(target), fingerprint(home)], before)
})

test('host needs explicit pair and rejects malformed files independently', async t => {
  const options = fixture(t)
  const { target, home } = options
  fs.writeFileSync(join(home, '.codex/hooks.json'), '{"SECRET":')
  assert.equal((await collectFast({ target })).host.status, 'skipped')
  for (const fields of [{ home }, { host: 'codex' }, { home, host: 'other' }]) {
    assert.deepEqual((await collectFast({ target, ...fields })).host.warnings, ['invalid_host_pair'])
  }
  const { snapshot, host } = await collectFast(options)
  assert.equal(snapshot.status, built ? 'ok' : 'unavailable')
  assert.equal(host.exitCode, 1)
  assert.deepEqual(host.warnings, ['invalid_config'])
  assert.equal(host.data, null)
  fs.unlinkSync(join(home, '.codex/hooks.json'))
  fs.writeFileSync(join(home, '.codex/config.toml'), 'SECRET = [')
  assert.deepEqual((await collectFast(options)).host.warnings, [built ? 'invalid_config' : 'missing_build'])
})

test('missing build in isolated copy still runs doctor', async t => {
  const options = fixture(t)
  const copy = join(options.home, '../diagnostics')
  fs.mkdirSync(copy)
  for (const name of ['fast.mjs', 'fast-worker.mjs']) {
    fs.copyFileSync(new URL('../' + name, import.meta.url), join(copy, name))
  }
  const installer = join(copy, '../installer')
  fs.mkdirSync(installer)
  const source = new URL('../../installer/', import.meta.url)
  for (const name of fs.readdirSync(source).filter(n => n.endsWith('.mjs'))) {
    fs.copyFileSync(new URL(name, source), join(installer, name))
  }
  const isolated = await import(pathToFileURL(join(copy, 'fast.mjs')))
  const result = await isolated.collectFast(options)
  assert.equal(result.snapshot.status, 'unavailable')
  assert.deepEqual(result.snapshot.warnings, ['missing_build'])
  assert.equal(result.host.status, 'ok')
  assert.deepEqual(result.host.data.managed, [])
})

test('bounded output, timeout and unsafe links', async t => {
  const options = fixture(t)
  const limited = await collectFast({ ...options, maxBytes: 10 })
  const timed = await collectFast({ ...options, timeoutMs: 1 })
  for (const key of ['host', 'snapshot']) {
    assert.equal(limited[key].status, 'error')
    assert.equal(limited[key].truncated, true)
    assert.equal(limited[key].data, null)
    assert.equal(timed[key].status, 'timeout')
  }
  fs.symlinkSync('/outside', join(options.home, '.codex/hooks.json'))
  fs.symlinkSync('/outside', join(options.target, 'package.json'))
  const linked = await collectFast(options)
  assert.deepEqual(linked.host.warnings, ['unsafe_input'])
  assert.deepEqual(linked.snapshot.warnings, [built ? 'unsafe_input' : 'missing_build'])
  assert.equal((await collectFast({ target: 'relative' })).snapshot.exitCode, null)
})

test('sampling limits are visible and installer failures stay independent', async t => {
  const options = fixture(t)
  for (let i = 0; i < 32; i++) fs.writeFileSync(join(options.target, 'SECRET-' + i), '')
  const storage = join(options.home, '.agent-fast-installer')
  fs.mkdirSync(storage, { mode: 0o700 })
  fs.writeFileSync(join(storage, 'manifest.json'), '{"payload":"SECRET"}', { mode: 0o600 })
  const result = await collectFast(options)
  if (built) {
    assert.equal(result.snapshot.truncated, false)
    assert.ok(result.snapshot.warnings.includes('snapshot_capped'))
  }
  assert.equal(result.host.status, 'error')
  assert.equal(result.host.exitCode, 1)
  assert.deepEqual(result.host.warnings, ['invalid_manifest'])
  assert.doesNotMatch(JSON.stringify(result), /SECRET/)
})
