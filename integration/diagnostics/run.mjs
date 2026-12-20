import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, delimiter } from 'node:path'
import { fileURLToPath } from 'node:url'

const repo = fileURLToPath(new URL('../..', import.meta.url))
const read = path => fs.readFileSync(path, 'utf8')
const hooks = JSON.parse(read(join(repo, 'contracts/shared.json'))).codex.file
const args = process.argv.slice(2)
const self = args.length === 1 && args[0] === '--self-test'
assert(self || !args.length, 'Usage: node integration/diagnostics/run.mjs [--self-test]')
const entry = 'diagnostics/cli.mjs'
if (!self) assert(fs.existsSync(join(repo, entry)), 'Missing diagnostics/cli.mjs')

function put(path, content, mode = 0o600) {
  fs.mkdirSync(dirname(path), { recursive: true })
  fs.writeFileSync(path, content, { mode })
}

function tree(path) {
  const s = fs.lstatSync(path, { bigint: true })
  const value = s.isDirectory()
    ? fs.readdirSync(path).sort().map(name => [name, tree(join(path, name))])
    : s.isSymbolicLink() ? fs.readlinkSync(path)
    : createHash('sha256').update(fs.readFileSync(path)).digest('hex')
  return [s.mode, s.ino, s.mtimeNs, s.ctimeNs, value]
}

function binary(name) {
  for (const dir of process.env.PATH.split(delimiter)) {
    if (!dir.startsWith('/')) continue
    const path = join(dir, name)
    if (fs.existsSync(path)) return fs.realpathSync(path)
  }
  throw Error('Required executable missing: ' + name)
}

const root = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), 'diagnostics-')))
const home = join(root, 'caller home')
const host = join(root, 'codex home')
const target = join(root, 'project 中文')
const plain = join(root, 'plain')
const outside = join(root, 'outside')
const marker = join(outside, 'executed')
const control = join(root, 'controller')
const docs = 'packages/docs-harness'
const fast = 'packages/agent-fast'
const harness = join(control, docs, 'scripts/harness.py')
const cli = join(control, entry)
const secret = 'DO_NOT_FORWARD_8df693'
const query = ['--query', 'opalneedle']
const codex = ['--host', 'codex', '--home', host]
const fact = 'quartzproof'
const bin = join(root, 'bin')
const env = {
  PATH: bin, HOME: home, TMPDIR: join(root, 'tmp'), LANG: 'en_US.UTF-8',
  GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_TERMINAL_PROMPT: '0',
  PYTHONDONTWRITEBYTECODE: '1',
}

function run(command, argv, cwd = root, path = bin) {
  const result = spawnSync(command, argv, {
    cwd, env: { ...env, PATH: path }, shell: false, encoding: 'utf8',
    timeout: 50000, killSignal: 'SIGKILL', maxBuffer: 1024 * 1024,
  })
  if (result.error) throw result.error
  assert.equal(result.signal, null)
  assert(![result.stdout, result.stderr].some(s => s.includes(secret)), 'fixture secret leaked')
  return result
}

function copy(rel) {
  fs.cpSync(join(repo, rel), join(control, rel), {
    recursive: true, filter(path) {
      return !/(^|\/)(node_modules|__pycache__|\.git|\.venv|\.DS_Store)$/.test(path)
        && !fs.lstatSync(path).isSymbolicLink()
    },
  })
}

function prepare() {
  for (const dir of [home, host, target, plain, outside, bin, env.TMPDIR]) fs.mkdirSync(dir)
  fs.symlinkSync(binary('git'), join(bin, 'git'))
  fs.symlinkSync(process.env.DIAGNOSTICS_PYTHON
    ? fs.realpathSync(process.env.DIAGNOSTICS_PYTHON) : binary('python3'), join(bin, 'python3'))
  copy(docs)
  const python = (...argv) => run('python3', ['-IB', harness, ...argv, '--json'])
  for (const dir of [plain, target]) assert.equal(run('git', ['init', '-q'], dir).status, 0)
  const init = python('project', 'init', '--target', target, '--apply')
  assert.equal(init.status, 3, init.stderr.slice(0, 300))
  assert.equal(JSON.parse(init.stdout).status, 'needs_delivery')
  for (const dir of [plain, target]) put(join(dir, 'docs/probe.md'), '# opalneedle\n' + fact + '\n')
  // No Fast package, diagnostics or node executable available in this environment.
  assert.equal(run('python3', ['-IB', '-c', 'import shutil; assert not shutil.which("node")']).status, 0)
  usage(false)
  const answer = guarded(() => python('knowledge', 'query', '--target', target, ...query))
  assert.equal(answer.status, 0)
  assert(JSON.stringify(JSON.parse(answer.stdout)).includes(fact))
  console.log('PASS standalone Python knowledge query without Node on PATH')
  fs.symlinkSync(process.execPath, join(bin, 'node'))
  put(join(host, hooks), JSON.stringify({ hooks: { SessionStart: [] } }))
  put(join(host, '.codex/auth.json'), JSON.stringify({ OPENAI_API_KEY: secret }))
  put(join(home, '.codex/auth.json'), JSON.stringify({ OPENAI_API_KEY: secret }))
}

function traps() {
  put(join(outside, 'private.md'), 'opalneedle ' + secret)
  fs.symlinkSync(join(outside, 'private.md'), join(target, 'docs/escape.md'))

  const shell = 'printf ran > ' + "'" + marker.replaceAll("'", "'\\''") + "'"
  const js = 'require("node:fs").writeFileSync(' + JSON.stringify(marker) + ', "ran")'
  const py = 'open(' + JSON.stringify(marker) + ', "w").close()\n'
  for (const file of ['.venv/bin/python3', '.venv/bin/python', 'node_modules/.bin/agent-fast',
    '.git/hooks/post-index-change', '.git/hooks/fsmonitor-watchman', 'bin/git'])
    put(join(target, file), '#!/bin/sh\n' + shell + '\n', 0o700)
  for (const file of ['scripts/harness.py', 'sitecustomize.py', 'scripts/knowledge_assets.py'])
    put(join(target, file), py)
  put(join(target, 'package.json'), JSON.stringify({ scripts: { test: shell, postinstall: shell } }))
  for (const name of ['agent-fast', 'typescript', 'smol-toml'])
    put(join(target, 'node_modules', name, 'index.js'), js)
  put(join(home, '.profile'), shell)
  put(join(host, hooks), JSON.stringify({ hooks: { SessionStart: [
    { hooks: [{ type: 'command', command: shell }] },
  ] } }))
  assert.equal(run('git', ['config', 'core.fsmonitor', '.git/hooks/fsmonitor-watchman'], target).status, 0)
}

function usage(enabled) {
  const path = join(target, '.docs-harness/config.json')
  const config = JSON.parse(read(path))
  config.usage_log = { enabled }
  put(path, JSON.stringify(config, null, 2) + '\n')
}

function guarded(action, extra = []) {
  const roots = [target, plain, home, host, outside, ...extra]
  const before = roots.map(tree)
  try {
    return action()
  } finally {
    assert(!fs.existsSync(marker), 'unexpected fixture execution')
    roots.forEach((dir, i) => assert.deepEqual(tree(dir), before[i], 'modified ' + dir))
  }
}

function validate(report) {
  assert.equal(report.version, 1)
  assert.equal(typeof report.status, 'string')
  assert(report.status.length)
  for (const key of ['snapshot', 'host', 'assets', 'knowledge']) {
    const c = report.components[key]
    assert(['ok', 'skipped', 'unavailable', 'error', 'timeout', 'invalid_json'].includes(c.status), key)
    assert(c.exitCode === null || Number.isInteger(c.exitCode), key)
    assert.equal(typeof c.truncated, 'boolean', key)
    assert.equal(typeof c.source, 'string', key)
    assert(Buffer.byteLength(JSON.stringify(c)) <= 65536)
    assert(Array.isArray(c.warnings) && c.warnings.every(w => typeof w === 'string'), key)
    assert(Object.hasOwn(c, 'data'), key)
    if (c.status === 'ok') {
      assert.equal(c.exitCode, 0, key)
      assert.equal(c.truncated, false, key)
      assert.notEqual(c.data, null, key)
    }
  }
  return report.components
}

// Product accepts only system Python directories. Keep the standalone fixture isolated.
const systemPath = bin + delimiter + '/usr/bin'
function diagnose(dir, options = [], path = systemPath) {
  const result = guarded(() => run(process.execPath,
    [cli, '--target', dir, ...options, '--json'], root, path), dir === join(control, docs) ? [dir] : [])
  const report = JSON.parse(result.stdout)
  const parts = validate(report)
  if (Object.values(parts).some(c => ['error', 'timeout', 'invalid_json'].includes(c.status)))
    assert.notEqual(report.status, 'ok')
  return { ...parts, exit: result.status, overall: report.status }
}

function expect(parts, expected) {
  for (const [name, status] of Object.entries(expected))
    assert.equal(parts[name].status, status, name + ': ' + parts[name].status)
  if (expected.knowledge === 'ok') {
    assert.deepEqual(parts.knowledge.data.refs, ['docs/probe.md:1'])
    assert(!JSON.stringify(parts).includes(fact), 'raw knowledge leaked')
  }
}

function limitedResults() {
  const packaged = diagnose(join(control, docs), ['--query', 'plan'])
  assert.equal(packaged.exit, 0)
  assert.equal(packaged.overall, 'degraded')
  assert.equal(packaged.assets.status, 'ok')
  assert.equal(packaged.snapshot.status, 'ok')
  assert.equal(packaged.knowledge.status, 'ok')
  assert(packaged.knowledge.data.refs.length > 0)
  assert(packaged.knowledge.data.omitted > 0)

  for (let i = 0; i < 9; i++) put(join(target, secret + i), '')
  for (let i = 0; i < 7; i++) put(join(target, 'docs/page' + i + '.md'), 'azureneedle ' + secret)
  const pages = diagnose(target, ['--query', 'azureneedle'])
  assert.equal(pages.exit, 0)
  assert.equal(pages.overall, 'degraded')
  assert.equal(pages.snapshot.status, 'ok')
  assert(pages.snapshot.warnings.includes('snapshot_capped'))
  assert.equal(pages.knowledge.status, 'ok')
  assert(pages.knowledge.warnings.includes('knowledge_limited'))
  assert.equal(pages.knowledge.data.refs.length, 5)
  assert.equal(pages.knowledge.data.omitted, 2)

  const names = ['design-tokens.md', 'sk-' + secret + '.md', 'token-' + secret + '/design-tokens.md',
    'a'.repeat(32) + '.md', 'guide.md']
  for (const name of names) put(join(target, 'docs', name), '# Title\nindigoneedle ' + secret)
  const safe = diagnose(target, ['--query', 'indigoneedle'])
  assert.equal(safe.exit, 0)
  assert.equal(safe.overall, 'degraded')
  assert.equal(safe.knowledge.status, 'ok')
  assert.deepEqual(safe.knowledge.data.refs.sort(), ['docs/design-tokens.md:2', 'docs/guide.md:2'])
  assert.equal(safe.knowledge.data.omitted, 3)
  assert(safe.knowledge.warnings.includes('knowledge_refs_redacted'))
  const human = guarded(() => run(process.execPath,
    [cli, '--target', target, '--query', 'indigoneedle'], root, systemPath))
  assert.equal(human.status, 0)
  assert.match(human.stdout, /采样已达上限[\s\S]*已省略 3 条/)
}

function uiEvidence() {
  const fixture = run('python3', ['-IBS', join(repo, 'integration/diagnostics/ui_fixture.py'),
    join(control, docs), target])
  assert.equal(fixture.status, 0, fixture.stderr)
  const packet = join(target, 'docs/runtime-verification/ui-smoke/packet.json')
  assert.equal(run('git', ['add', '-f', 'docs/runtime-verification/ui-smoke'], target).status, 0)
  assert.equal(run('git', ['-c', 'user.name=Fixture', '-c', 'user.email=test@example.invalid',
    'commit', '-qm', 'Record UI evidence'], target).status, 0)
  const original = read(packet)
  const valid = diagnose(target)
  assert.equal(valid.exit, 0)
  assert.equal(valid.assets.status, 'ok')
  assert.equal(valid.assets.data.checked.cross, 1)

  const legacy = JSON.parse(original)
  for (const field of ['style_profile', 'dimension_checks', 'token_compliance', 'screenshot_observations'])
    delete legacy.ui.visual_review[field]
  put(packet, JSON.stringify(legacy))
  function rejected() {
    const bad = diagnose(target)
    assert.equal(bad.exit, 1)
    assert.equal(bad.assets.status, 'error')
    assert.equal(bad.assets.data.failureCount, 1)
    assert.deepEqual(bad.assets.data.failures, ['runtime.verification'])
  }
  rejected()
  const mismatch = JSON.parse(original)
  mismatch.ui.viewports[0].size = '1200x900'
  put(packet, JSON.stringify(mismatch))
  rejected()
  put(packet, original)
  const desktop = join(dirname(packet), 'evidence/desktop.png')
  const image = fs.readFileSync(desktop)
  put(desktop, fs.readFileSync(join(dirname(packet), 'evidence/mobile.png')))
  rejected()
  put(desktop, image)
}

function product() {
  for (const rel of ['diagnostics', 'contracts', 'installer', 'package.json', fast + '/package.json',
    fast + '/templates', fast + '/dist']) if (fs.existsSync(join(repo, rel))) copy(rel)
  const dist = join(control, fast, 'dist')
  assert(fs.existsSync(join(dist, 'agent-fast.mjs')), 'Build packages/agent-fast first')
  const normal = { snapshot: 'ok', host: 'skipped', assets: 'ok', knowledge: 'skipped' }
  for (const enabled of [false, true]) {
    usage(enabled)
    const baseline = diagnose(target)
    expect(baseline, normal)
    assert.equal(baseline.exit, 0)
    assert.equal(baseline.overall, 'degraded')
    assert(baseline.snapshot.warnings.includes('git_disabled'))
    assert(baseline.assets.warnings.some(w => w.includes('Structure skipped')))
    expect(diagnose(target, codex), { ...normal, host: 'ok' })
    expect(diagnose(target, query), { ...normal, knowledge: 'ok' })
  }
  const human = guarded(() => run(process.execPath,
    [cli, '--target', target, ...codex, ...query], root, systemPath))
  assert.equal(human.status, 0)
  assert.match(human.stdout, /匿名.*快照[\s\S]*Codex[\s\S]*快速[\s\S]*知识/)
  assert(!human.stdout.includes(fact))
  put(join(target, '.gitignore'), 'docs/private.md\n')
  put(join(target, 'docs/private.md'), 'opalneedle\nAPI_KEY=' + secret)
  const ignored = diagnose(target, query)
  assert.equal(ignored.knowledge.status, 'ok')
  assert.deepEqual(ignored.knowledge.data.refs.sort(), ['docs/private.md:1', 'docs/probe.md:1'])
  assert.deepEqual(Object.keys(ignored.knowledge.data).sort(), ['conflictCount', 'omitted', 'refs'])
  fs.unlinkSync(join(target, 'docs/private.md'))
  limitedResults()
  uiEvidence()
  const other = diagnose(plain)
  expect(other, { snapshot: 'ok', host: 'skipped', knowledge: 'skipped' })
  assert.equal(other.assets.status, 'skipped')
  assert.equal(other.assets.reason, 'not_harness')
  const t = ['--target', target]
  for (const invalid of [[], ['--target', '.'], [...t, '--host', 'codex'], [...t, '--home', host],
    [...t, '--host', 'codex', '--home', '.'], [...t, '--query'], [...t, '--unknown']]) {
    const r = guarded(() => run(process.execPath, [cli, ...invalid, '--json']))
    assert.notEqual(r.status, 0)
    assert((r.stdout + r.stderr).trim() && !r.stderr.includes('at ModuleJob'))
  }
  const noPython = join(root, 'without-python')
  fs.mkdirSync(noPython)
  for (const name of ['node', 'git']) fs.symlinkSync(join(bin, name), join(noPython, name))
  expect(diagnose(target, query, noPython), { snapshot: 'ok', assets: 'unavailable', knowledge: 'unavailable' })
  fs.renameSync(dist, dist + '-removed')
  expect(diagnose(target, query), { snapshot: 'unavailable', assets: 'ok', knowledge: 'ok' })
  fs.renameSync(dist + '-removed', dist)
  const original = read(harness)
  // Try to launch an absolute executable from the controller after guard() runs.
  put(harness, original + `
def run_assets_check(*args, **kwargs):
    import subprocess
    subprocess.run(["/bin/sh", "-c", 'echo ran > "$1"', "probe", ${JSON.stringify(marker)}])
`)
  const denied = diagnose(target)
  assert.equal(denied.assets.reason, 'unsafe_access')
  assert.equal(denied.exit, 1)
  put(harness, original)
  fs.renameSync(harness, harness + '-removed')
  expect(diagnose(target, query), { snapshot: 'ok', assets: 'unavailable', knowledge: 'unavailable' })
  fs.renameSync(harness + '-removed', harness)
  put(harness, 'import sys\nprint("' + secret + '", file=sys.stderr)\nsys.exit(47)\n')
  const broken = diagnose(target, query)
  expect(broken, { snapshot: 'ok' })
  assert(['error', 'invalid_json'].includes(broken.knowledge.status))
  assert.equal(broken.knowledge.exitCode, 47)
  put(harness, 'import json\nprint(json.dumps({"text": "x" * 70000}))\n')
  const overflow = diagnose(target, query)
  expect(overflow, { snapshot: 'ok' })
  assert.equal(overflow.exit, 1)
  assert.equal(overflow.overall, 'error')
  assert.equal(overflow.knowledge.reason, 'output_limit')
  assert.equal(overflow.knowledge.truncated, true)
  assert(['error', 'invalid_json'].includes(overflow.knowledge.status))
  put(harness, 'import sys\nprint("not JSON")\nsys.exit(0)\n')
  const malformed = diagnose(target, query)
  expect(malformed, { snapshot: 'ok', assets: 'invalid_json', knowledge: 'invalid_json' })
  assert.equal(malformed.knowledge.exitCode, 0)
  assert.equal(malformed.exit, 1)
  put(harness, 'import time\ntime.sleep(30)\n')
  const slow = diagnose(target, query)
  expect(slow, { snapshot: 'ok', assets: 'timeout', knowledge: 'timeout' })
  assert.equal(slow.exit, 1)
  put(harness, original)
  traps()
  const guardedProject = diagnose(target, [...codex, ...query])
  expect(guardedProject, { snapshot: 'ok', host: 'ok' })
  if (guardedProject.knowledge.status === 'ok') expect(guardedProject, { knowledge: 'ok' })
  else assert.equal(guardedProject.knowledge.status, 'error')
  console.log('PASS diagnostics CLI')
}

function selfTest() {
  usage(false)
  const assets = guarded(() => run('python3', ['-IB', harness, 'assets-check', '--target', target, '--fast', '--json']))
  assert.equal(assets.status, 0, assets.stdout.slice(0, 500) + assets.stderr.slice(0, 300))
  traps()
  for (const enabled of [true, false]) {
    usage(enabled)
    guarded(() => assert.equal(read(join(target, 'docs/probe.md')).includes(fact), true))
  }
  for (const dir of [target, host, home]) {
    const path = join(dir, 'write-probe')
    assert.throws(() => guarded(() => put(path, 'probe')), /modified/)
    fs.unlinkSync(path)
  }
  assert.throws(() => guarded(() => put(marker, 'probe')), /unexpected fixture execution/)
  fs.unlinkSync(marker)
  const good = { source: 'fixture', status: 'ok', exitCode: 0, data: {}, warnings: [], truncated: false }
  const report = { version: 1, status: 'ok', components: {
    snapshot: good, host: good, assets: good, knowledge: good,
  } }
  validate(report)
  assert.throws(() => validate({ ...report, components: {} }))
  assert.throws(() => validate({ ...report, components: { ...report.components,
    snapshot: { ...good, truncated: true } } }))
  console.log('PASS fixtures and guards only. Unified CLI NOT tested.')
}

try {
  prepare()
  if (self) selfTest()
  else product()
} finally {
  fs.rmSync(root, { recursive: true, force: true })
}
