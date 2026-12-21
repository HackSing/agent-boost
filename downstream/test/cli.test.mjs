import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

const cli = fileURLToPath(new URL('../cli.mjs', import.meta.url))
const HAS_POSIX = process.platform !== 'win32' && typeof process.getuid === 'function'

function fixture(t) {
  const root = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), 'registry-')))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  function dir(name) {
    const path = join(root, name)
    fs.mkdirSync(path, { mode: 0o700 })
    return path
  }
  function user(id) {
    const home = dir(id)
    function call(ok, args) {
      const result = spawnSync(process.execPath, [cli, ...args, '--json'], {
        cwd: root, env: { HOME: home, PATH: root }, encoding: 'utf8', timeout: 5000
      })
      assert.equal(result.status, ok ? 0 : 1, result.stderr + result.stdout)
      if (ok) return JSON.parse(result.stdout).projects
    }
    return {
      home, file: join(home, '.agent-fast-downstreams/projects.json'),
      run: (...args) => call(true, args), fail: (...args) => call(false, args)
    }
  }
  return { root, dir, a: user('a'), b: user('b') }
}

test('no discovery or initialization, independent users and variable counts', t => {
  const { a, b, dir, root } = fixture(t)
  const old = dir('legacy')
  fs.writeFileSync(join(root, 'maintenance.md'), old)
  fs.writeFileSync(join(a.home, 'downstream.json'), JSON.stringify([old]))
  assert.deepEqual(a.run('list'), [])
  assert.deepEqual(a.run('status'), [])
  assert.deepEqual(fs.readdirSync(a.home), ['downstream.json'])
  a.fail('remove', 'legacy')
  for (let i = 0; i < 13; i++) {
    a.run('add', 'p' + i, '--path', dir('project ' + i), '--group', i % 2 ? '甲' : '乙')
  }
  assert.equal(a.run('list').length, 13)
  assert.equal(a.run('status', '--group', '甲').length, 6)
  assert.deepEqual(b.run('list'), [])
  b.run('add', 'p0', '--path', old)
  assert.equal(b.run('list')[0].path, old)
  assert.equal(a.run('list', '--group', '乙').length, 7)
})

test('read-only metadata, stale paths, edits and unregister', t => {
  const { a, dir } = fixture(t)
  const project = dir('project')
  dir('project/.docs-harness')
  fs.writeFileSync(join(project, '.docs-harness/config.json'), 'bad json')
  fs.writeFileSync(join(project, '.git'), 'gitdir: missing')
  fs.writeFileSync(join(project, 'package.json'), '{"scripts":{"status":"touch changed"}}')
  const snapshot = () => fs.readdirSync(project, { recursive: true }).map(name => {
    const path = join(project, name)
    return [name, fs.statSync(path).mtimeMs, fs.statSync(path).isFile() && fs.readFileSync(path)]
  })
  const before = snapshot()
  const temp = dir('temp')
  a.run('add', 'one', '--path', temp)
  fs.rmdirSync(temp)
  assert.equal(a.run('status')[0].state, 'missing')
  if (HAS_POSIX) {
    fs.symlinkSync(project, temp)
    assert.equal(a.run('status')[0].state, 'invalid')
  }
  a.run('update', 'one', '--path', project, '--group', 'blue')
  const stamp = fs.statSync(a.file).mtimeMs
  assert.deepEqual(a.run('status', 'one', '--group', 'blue'), [{
    name: 'one', path: project, group: 'blue', state: 'directory', gitMarker: true, docsConfig: true
  }])
  assert.equal(fs.statSync(a.file).mtimeMs, stamp)
  assert.equal(a.run('update', 'one', '--ungroup')[0].group, null)
  a.run('remove', 'one')
  assert.deepEqual(a.run('list'), [])
  assert.deepEqual(snapshot(), before)
})

test('invalid input, duplicate aliases, corrupt data and concurrent writer fail closed', t => {
  const { a, dir, root } = fixture(t)
  const project = dir('p')
  const alias = join(root, 'alias')
  if (HAS_POSIX) fs.symlinkSync(project, alias)
  a.run('add', 'one', '--path', project)
  const original = fs.readFileSync(a.file)
  if (HAS_POSIX) assert.equal(fs.statSync(a.file).mode & 0o777, 0o600)
  a.fail('add', 'one', '--path', dir('other'))
  if (HAS_POSIX) a.fail('add', 'two', '--path', alias)
  a.fail('update', 'one', '--path', join(root, 'missing'))
  a.fail('update', 'one', '--group', 'a', '--group', 'b')
  a.fail('remove', 'none')
  fs.writeFileSync(a.file + '.pending', 'busy')
  a.fail('remove', 'one')
  assert.equal(fs.readFileSync(a.file + '.pending', 'utf8'), 'busy')
  fs.unlinkSync(a.file + '.pending')
  assert.deepEqual(fs.readFileSync(a.file), original)
  const [item] = a.run('list')
  for (const bad of ['{', '{"version":2,"projects":[]}', JSON.stringify({
    version: 1, projects: [item, { ...item, name: 'two' }]
  })]) {
    fs.writeFileSync(a.file, bad)
    a.fail('list')
    a.fail('remove', 'one')
    assert.equal(fs.readFileSync(a.file, 'utf8'), bad)
  }
  if (HAS_POSIX) {
    fs.unlinkSync(a.file)
    const target = join(project, 'target')
    fs.writeFileSync(target, original, { mode: 0o600 })
    fs.symlinkSync(target, a.file)
    a.fail('remove', 'one')
    assert.deepEqual(fs.readFileSync(target), original)
  }
})

test('unsafe directory, permissions and project overlap are rejected', { skip: !HAS_POSIX }, t => {
  const { a, dir } = fixture(t)
  const project = dir('project')
  const storage = join(a.home, '.agent-fast-downstreams')
  fs.symlinkSync(project, storage)
  a.fail('list')
  a.fail('add', 'one', '--path', project)
  assert.deepEqual(fs.readdirSync(project), [])
  fs.unlinkSync(storage)
  a.fail('add', 'home', '--path', a.home)
  a.run('add', 'one', '--path', project)
  fs.chmodSync(a.file, 0o644)
  a.fail('remove', 'one')
  assert.ok(fs.existsSync(a.file))
})
