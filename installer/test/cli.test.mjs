import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, realpath, rm, symlink, writeFile, readdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { main } from '../cli.mjs'

async function sandbox(t) {
  const home = await realpath(await mkdtemp(join(tmpdir(), 'host cli-')))
  t.after(() => rm(home, { recursive: true, force: true }))
  return home
}

const selection = ['--host', 'codex', '--module', 'both']
const secret = 'token-DO-NOT-PRINT'
const cli = fileURLToPath(new URL('../cli.mjs', import.meta.url))

test('passes only selected options and planner, projects transaction output', async t => {
  const home = await sandbox(t)
  for (const action of ['install', 'uninstall', 'rollback']) {
    for (const apply of [false, true]) {
      const args = action === 'rollback' ? ['--id', '55a9a440-93e3-4194-b19f-b7f40ae26c02'] : selection
      const expected = action === 'rollback' ? { id: '55a9a440-93e3-4194-b19f-b7f40ae26c02' } : { host: 'codex', module: 'both' }
      const planInstall = () => assert.fail('only executor may call planner')
      let received
      const execute = async (options, planner) => {
        received = { options, planner }
        return { ok: true, applied: apply, id: '6b7c9a51-c76b-4101-a09a-6444d63d5380', warnings: [secret],
          changes: [{ path: '.codex/hooks.json', before: Buffer.from(secret), after: secret, backup: secret }] }
      }
      const argv = [action, ...args, '--home', home, '--json']
      if (apply) argv.push('--apply')
      const { code, output } = await main(argv, { execute, planInstall })
      assert.deepEqual(received, { options: { action, ...expected, home, apply }, planner: planInstall })
      assert.equal(code, 0)
      assert.deepEqual(JSON.parse(output), { ok: true, action, applied: apply, warningCount: 1,
        changes: [{ path: '.codex/hooks.json' }], ...(apply ? { id: '6b7c9a51-c76b-4101-a09a-6444d63d5380' } : {}) })
    }
  }
})

test('refuses invalid requests before calling executor', async t => {
  const home = await sandbox(t)
  await symlink(home, join(home, 'alias'))
  await writeFile(join(home, 'file'), secret)
  let calls = 0
  for (const argv of [
    [], ['init'], ['upgrade'], ['project', 'init', '--apply'], ['install'], ['install', '--host', 'codex'],
    ['install', '--module', 'both'], ['doctor', ...selection, '--apply'],
    ['install', ...selection, '--apply', '--apply'], ['install', ...selection, '--host', 'claude'],
    ['install', ...selection, '--token', secret], ['install', ...selection, '--json'],
    ['uninstall', ...selection, '--id', 'x'], ['rollback'], ['rollback', '--id', '../x'],
    ['rollback', '--id', 'x', ...selection], ['rollback', '--id', '--apply'],
    ...['all fast','skip docs','pi both','pi docs','qoder fast','zcode both','codex all','constructor docs']
      .map(pair => ['install', '--host', pair.split(' ')[0], '--module', pair.split(' ')[1]])
  ]) {
    const result = await main([...argv, '--home', home, '--json'], { execute() { calls++ } })
    assert.equal(result.code, 2, JSON.stringify(argv))
    assert.equal(JSON.parse(result.output).ok, false)
    assert.ok(!result.output.includes(secret))
  }
  for (const path of ['/', '.', '', home + '/../x', join(home, 'file'), join(home, 'alias'), join(home, 'missing')]) {
    assert.equal((await main(['install', ...selection, '--home', path], { execute() { calls++ } })).code, 2)
  }
  assert.equal(calls, 0)
})

test('fails closed on executor errors and missing transaction IDs', async t => {
  const home = await sandbox(t)
  for (const execute of [
    () => { throw new Error(secret) },
    () => ({ ok: false, error: secret }),
    () => ({ ok: true, applied: true, changes: [{ path: '.codex/hooks.json' }] })
  ]) {
    for (const flags of [[], ['--json']]) {
      const result = await main(['install', ...selection, '--apply', '--home', home, ...flags], { execute })
      assert.equal(result.code, 1)
      assert.ok(!result.output.includes(secret))
    }
  }
})

test('actual entry point reports only local presence and never assumes host trust or loading', async t => {
  const home = await sandbox(t)
  await mkdir(join(home, '.codex'))
  await writeFile(join(home, '.codex/hooks.json'), secret)
  const invoke = (...args) => spawnSync(process.execPath, [cli, ...args], { env: { HOME: home }, encoding: 'utf8' })
  assert.match(invoke('--help').stdout, /--apply/)
  assert.equal(invoke('install', '--json').status, 2)
  const result = invoke('doctor', ...selection, '--json')
  assert.equal(result.status, 0)
  assert.equal(result.stderr, '')
  assert.deepEqual(JSON.parse(result.stdout), { action: 'doctor', host: 'codex', module: 'both',
    ok: true, applied: false, changes: [], trust: 'unverified', loaded: 'not_queried', runtime: 'untested',
    managed: [], configuration: [{ path: '.codex/config.toml', present: false }, { path: '.codex/hooks.json', present: true }] })
  assert.deepEqual(await readdir(home), ['.codex'])
  await symlink(home, join(home, '.claude'))
  assert.equal(invoke('doctor', '--host', 'claude', '--module', 'fast').status, 1)
})

test('only names known files in diagnostics and distinguishes a no-op from a write', async t => {
  const home = await sandbox(t)
  const args = ['uninstall', ...selection, '--apply', '--home', home]
  const execute = () => ({ ok: true, applied: false, changes: [] })
  assert.match((await main(args, { execute })).output, /unchanged/)
  for (const path of ['.codex/hooks.json', secret]) {
    const result = await main([...args, '--json'], {
      execute: () => ({ ok: false, error: 'conflict at ' + path })
    })
    assert.equal(result.code, 1)
    const failure = JSON.parse(result.output)
    assert.equal(failure.error, 'managed_file_changed')
    assert.equal(failure.path, path === secret ? undefined : path)
    assert.ok(!result.output.includes(secret))
  }
})
