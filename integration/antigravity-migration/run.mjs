import assert from 'node:assert/strict'
import fs from 'node:fs'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const repo = join(here, '../..')
const pkg = join(repo, 'packages/agent-fast')
const read = p => fs.readFileSync(p, 'utf8')
const json = p => JSON.parse(read(p))
const digest = bytes => createHash('sha256').update(bytes).digest('hex')
const tools = ['batch_search', 'apply_edits', 'read_slices', 'quick_outline', 'run_checks']
const secret = 'PRIVATE_FIXTURE_47ee'
const old = 'agy-fast'
const current = 'agent-fast'
const put = (file, value) => {
  fs.mkdirSync(dirname(file), { recursive: true })
  fs.writeFileSync(file, typeof value === 'string' ? value : JSON.stringify(value), { mode: 0o600 })
}

// Include empty directories and the ledger for no-write checks. Restoration may
// leave empty directories and transaction history.
function snapshot(dir, restore = false) {
  const rows = []
  function visit(rel) {
    const file = join(dir, rel)
    const s = fs.lstatSync(file, { bigint: true })
    assert(s.isFile() || s.isDirectory(), 'unexpected link or special file')
    if (!restore || s.isFile()) rows.push([rel, Number(s.mode), restore ? '' : String(s.ctimeNs),
      s.isFile() ? digest(fs.readFileSync(file)) : ''])
    if (s.isDirectory()) for (const name of fs.readdirSync(file).sort()) {
      if (!restore || rel || name !== '.agent-fast-installer') visit(join(rel, name))
    }
  }
  visit('')
  return digest(JSON.stringify(rows))
}

function sandbox(root) {
  const home = join(root, 'test home')
  const base = join(home, '.gemini/config')
  const config = join(base, 'config.json')
  const plugins = join(base, 'plugins')
  const plugin = join(plugins, current)
  const legacy = join(plugins, old)
  const bin = join(root, 'bin')
  const cwd = join(root, 'workspace')
  const trap = join(root, 'unexpected-execution')
  for (const dir of [home, bin, cwd]) fs.mkdirSync(dir)
  fs.symlinkSync(process.execPath, join(bin, 'node'))
  for (const name of ['agy', 'antigravity', 'curl', 'wget', 'npm', old, current]) {
    const path = join(bin, name)
    put(path, '#!/bin/sh\ntouch "$TRAP"\nexit 97\n')
    fs.chmodSync(path, 0o700)
  }
  const env = {
    HOME: home, TMPDIR: root, PATH: bin + ':/usr/bin:/bin', TRAP: trap,
    PYTHONDONTWRITEBYTECODE: '1', DOCS_HARNESS_SKIP_HOST_PLUGINS: '1',
    AGENT_FAST_CACHE_DIR: join(root, 'cache'), npm_config_offline: 'true',
    npm_config_update_notifier: 'false', GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_CONFIG_NOSYSTEM: '1', GIT_ALLOW_PROTOCOL: 'file', GIT_CONFIG_COUNT: '1',
    GIT_CONFIG_KEY_0: 'core.hooksPath', GIT_CONFIG_VALUE_0: '/dev/null'
  }
  function node(args, input, extra = {}) {
    const r = spawnSync(process.execPath, args, {
      cwd, env: { ...env, ...extra }, input, encoding: 'utf8', timeout: 30000
    })
    assert(!fs.existsSync(trap), 'unexpected host or downloader execution')
    assert.ifError(r.error)
    assert(![r.stdout, r.stderr].some(s => s.includes(secret)), 'private configuration leaked')
    return r
  }
  function cli(expect, module = 'fast', replace = false, action = 'install', id) {
    const before = snapshot(home)
    const apply = !['preview', 'blocked-preview', 'doctor'].includes(expect)
    const reject = ['blocked-preview', 'reject'].includes(expect)
    const args = [join(repo, 'installer/cli.mjs'), action, '--home', home, '--json']
    if (action === 'rollback') args.push('--id', id)
    else args.push('--host', 'antigravity', '--module', module)
    if (replace) args.push('--replace-agy-fast')
    if (apply) args.push('--apply')
    const crash = expect === 'interrupt'
    const target = replace ? config : join(plugin, 'plugin.json')
    if (crash) args.unshift('--import', join(here, 'interrupt.mjs'))
    const r = node(args, '', crash ? { INTERRUPT_AT: target } : {})
    if (crash) {
      assert.equal(r.status, 86)
      assert.notEqual(snapshot(home), before)
      return
    }
    const out = JSON.parse(r.stdout)
    const detail = [action, module, expect, out.error].join(' ')
    if (!apply || reject || expect === 'noop') assert.equal(snapshot(home), before, detail + ' mutated HOME')
    assert.equal(r.status, reject ? 1 : 0, detail)
    assert.equal(out.action, action)
    assert.equal(out.ok, !reject)
    assert.equal(out.applied, expect === 'apply')
    assert(Array.isArray(out.changes))
    if (reject) {
      assert(out.error && out.error !== 'operation_failed' && out.hint?.trim(), detail)
      assert.deepEqual(out.changes, [])
    } else if (expect === 'doctor') {
      assert.equal(out.loaded, 'not_queried')
      assert.equal(out.trust, 'unverified')
      assert.equal(out.runtime, 'untested')
    } else if (expect === 'noop') assert.deepEqual(out.changes, [])
    else {
      assert(out.changes.length)
      if (apply) assert.match(out.id, /^[a-f0-9-]{36}$/)
    }
    return out
  }
  function seed(enabled) {
    const entries = { unrelated: { enabled: true, data: secret } }
    if (enabled !== undefined) entries[old] = { enabled, extra: 42 }
    put(config, { plugins: entries, custom: [secret] })
    put(join(legacy, 'plugin.json'), { name: old, version: '1.0.0' })
    put(join(legacy, 'mcp_config.json'), { mcpServers: { fast: { command: old } } })
    put(join(legacy, 'hooks.json'), { legacy: { SessionStart: [{ type: 'command', command: old }] } })
    put(join(legacy, 'rules/AGENTS.local.md'), 'Handwritten ' + secret)
    put(join(base, 'rules/personal.md'), secret)
  }
  function selected() {
    const entries = fs.existsSync(config) ? json(config).plugins : {}
    return fs.readdirSync(plugins).sort().filter(name => {
      const manifest = join(plugins, name, 'plugin.json')
      if (!fs.existsSync(manifest)) return false
      assert.equal(json(manifest).name, name)
      const enabled = entries?.[name]?.enabled
      assert(enabled === undefined || typeof enabled === 'boolean')
      return enabled !== false
    })
  }
  function inspect() {
    assert.deepEqual(selected(), [current], 'expected one provider')
    assert.equal(fs.realpathSync(plugin), plugin)
    const doc = file => json(join(plugin, file))
    assert.equal(doc('plugin.json').version, json(join(pkg, 'package.json')).version)
    const servers = doc('mcp_config.json').mcpServers
    assert.deepEqual(Object.keys(servers), ['fast'])
    const { command, args, tools: eager } = servers.fast
    assert.equal(command, 'node')
    assert.deepEqual(args, ['${PLUGIN_ROOT}/dist/mcp-server.mjs', '--host', 'antigravity', '--tools', tools.join(',')])
    assert.deepEqual(eager, Object.fromEntries(tools.map(t => [t, { eager: true }])))
    const rules = read(join(plugin, 'rules/AGENTS.md'))
    for (const t of tools) assert(rules.includes(t))
    const hooks = doc('hooks.json')
    const global = join(base, 'hooks.json')
    const starts = [...Object.values(hooks), ...Object.values(fs.existsSync(global) ? json(global) : {})]
      .filter(h => h.enabled !== false).flatMap(h => h.SessionStart ?? [])
    assert.equal(starts.length, 1)
    assert.equal(starts[0].type, 'command')
    // Reviewed node -e wrapper in src/adapters/antigravity.ts. Never eval arbitrary manifest text.
    const wrapper = starts[0].command
    assert.equal(digest(wrapper), '1ecd8a81a4330a94351f03d20ce3e6b8e258070b185ba23cc75e6ea833326394')
    for (const name of ['mcp-server.mjs', 'hook-bridge.mjs']) {
      const file = join(plugin, 'dist', name)
      assert.equal(fs.realpathSync(file), file)
      assert.equal(digest(fs.readFileSync(file)), digest(fs.readFileSync(join(pkg, 'dist', name))))
    }
    return { args, wrapper }
  }
  function runtime() {
    const { args, wrapper } = inspect()
    const file = join(cwd, 'example.js')
    put(file, 'export function isolatedOutlineMarker() {}\n')
    const before = snapshot(cwd)
    const input = [
      { id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'fake', version: '1' } } },
      { method: 'notifications/initialized' },
      { id: 2, method: 'tools/list' },
      { id: 3, method: 'tools/call', params: { name: 'quick_outline', arguments: { cwd, paths: ['example.js'] } } }
    ].map(m => JSON.stringify({ jsonrpc: '2.0', ...m }) + '\n').join('')
    const extra = { PLUGIN_ROOT: plugin }
    const mcp = node([args[0].replace('${PLUGIN_ROOT}', () => plugin), ...args.slice(1)], input, extra)
    assert.equal(mcp.status, 0)
    const replies = mcp.stdout.trim().split('\n').map(line => JSON.parse(line))
    const result = id => {
      const matches = replies.filter(m => m.id === id)
      assert.equal(matches.length, 1)
      assert.equal(matches[0].jsonrpc, '2.0')
      assert(matches[0].result)
      return matches[0].result
    }
    assert.equal(result(1).serverInfo.name, current)
    assert.deepEqual(result(2).tools.map(t => t.name).sort(), tools.toSorted())
    assert(!result(3).isError)
    assert.match(result(3).content[0].text, /isolatedOutlineMarker/)
    const hook = node(['-e', JSON.parse(wrapper.slice('node -e '.length))], JSON.stringify({ cwd }), extra)
    assert.equal(hook.status, 0)
    const { injectSteps } = JSON.parse(hook.stdout)
    assert.equal(injectSteps.length, 1)
    const message = injectSteps[0].systemMessage.systemMessage
    assert.equal(message.split('[agent-fast startup snapshot]').length, 2)
    assert(message.includes(cwd))
    assert.equal(snapshot(cwd), before)
  }
  // The standalone CLI invokes agy enable/disable if discoverable. Give
  // just that fixture builder an empty search directory.
  function standalone(action) {
    const result = node([join(pkg, 'dist/agent-fast.mjs'), action, '--targets',
      'antigravity', '--json'], '', { PATH: cwd })
    assert.equal(result.status, 0)
  }
  return { home, base, config, plugin, legacy, seed, cli, inspect, runtime, selected, standalone }
}

let failures = 0
function test(name, fn) {
  const root = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), 'agy-check-')))
  try {
    fn(sandbox(root))
    console.log('PASS', name)
  } catch (error) {
    failures++
    console.error('FAIL', name, error.stack)
  } finally {
    fs.rmSync(root, { recursive: true })
  }
}
const self = process.argv[2] === '--self-test'
assert.deepEqual(process.argv.slice(2), self ? ['--self-test'] : [])
console.log('Real Antigravity activation and loading UNVERIFIED')
test('clean install, simulated selection, real MCP and SessionStart', s => {
  const before = snapshot(s.home, true)
  const preview = s.cli('preview', 'both')
  const applied = s.cli('apply', 'both')
  assert.deepEqual(applied.changes, preview.changes)
  s.cli('noop', 'both')
  s.cli('doctor', 'both', false, 'doctor')
  s.runtime()
  s.cli('apply', 'both', false, 'rollback', applied.id)
  assert.equal(snapshot(s.home, true), before)
})
test('disabled legacy stays disabled', s => {
  s.seed(false)
  const before = snapshot(s.home, true)
  const config = read(s.config)
  s.cli('apply')
  s.inspect()
  assert.equal(read(s.config), config)
  s.cli('apply', 'fast', false, 'uninstall')
  assert.equal(snapshot(s.home, true), before)
})
test('simulator rejects duplicate providers, hooks and substituted code', s => {
  s.cli('apply')
  s.seed(true)
  assert.throws(s.inspect, /expected one provider/)
  s.seed(false)
  s.inspect()
  const hooks = join(s.plugin, 'hooks.json')
  const original = read(hooks)
  const duplicate = Object.values(json(hooks))[0]
  put(hooks, { ...json(hooks), duplicate })
  assert.throws(s.inspect, assert.AssertionError)
  put(hooks, original)
  put(join(s.plugin, 'dist/mcp-server.mjs'), 'throw Error()')
  assert.throws(s.inspect, assert.AssertionError)
  assert.equal(s.cli('reject', 'fast', false, 'uninstall').error, 'managed_file_changed')
})
function recovery(s, replace) {
  if (replace) s.seed(true)
  const before = snapshot(s.home, true)
  s.cli('interrupt', 'fast', replace)
  assert.equal(s.cli('blocked-preview', 'fast', replace).error, 'recovery_required')
  const retry = s.cli('apply', 'fast', replace)
  assert.equal(retry.recovered, true)
  s.inspect()
  s.cli('apply', 'fast', false, 'rollback', retry.id)
  assert.equal(snapshot(s.home, true), before)
}
test('interrupted baseline write and recovery', s => recovery(s, false))
if (self) console.log('SKIP migration scenarios (--self-test)')
else {
  for (const enabled of [undefined, true]) {
    test(enabled ? 'explicit legacy and rollback by id' : 'implicit legacy and rollback by id', s => {
      s.seed(enabled)
      const before = snapshot(s.home, true)
      const legacy = snapshot(s.legacy)
      const refusal = s.cli('reject')
      assert.match(JSON.stringify(refusal), /agy-fast|legacy|provider/i)
      const preview = s.cli('preview', 'fast', true)
      assert(preview.changes.some(c => c.path === '.gemini/config/config.json'))
      const applied = s.cli('apply', 'fast', true)
      assert.deepEqual(applied.changes, preview.changes)
      assert.equal(snapshot(s.legacy), legacy)
      const cfg = json(s.config)
      assert.deepEqual(cfg.custom, [secret])
      assert.deepEqual(cfg.plugins.unrelated, { enabled: true, data: secret })
      assert.equal(cfg.plugins[old].enabled, false)
      if (enabled) assert.equal(cfg.plugins[old].extra, 42)
      assert.equal(read(join(s.base, 'rules/personal.md')), secret)
      s.cli('noop', 'fast', true)
      s.runtime()
      s.cli('preview', 'fast', false, 'rollback', applied.id)
      s.cli('apply', 'fast', false, 'rollback', applied.id)
      assert.equal(snapshot(s.home, true), before)
      assert.deepEqual(s.selected(), [old])
    })
  }
  for (const first of ['fast', 'docs']) {
    test('migrate both then remove ' + first, s => {
      s.seed(true)
      const before = snapshot(s.home, true)
      const hooks = join(s.base, 'hooks.json')
      const script = join(s.home, '.docs-harness/hooks/context_budget_hook.py')
      s.cli('reject', 'both')
      s.cli('preview', 'both', true)
      s.cli('apply', 'both', true)
      s.cli('noop', 'both', true)
      s.inspect()
      assert(json(hooks)['docs-harness-context-budget'].enabled)
      const docs = [hooks, script].map(read)
      s.cli('apply', first, false, 'uninstall')
      if (first === 'fast') {
        assert.deepEqual(s.selected(), [old])
        assert.deepEqual([hooks, script].map(read), docs)
      } else {
        assert(!fs.existsSync(hooks) && !fs.existsSync(script))
        s.inspect()
      }
      s.cli('apply', first === 'fast' ? 'docs' : 'fast', false, 'uninstall')
      assert.equal(snapshot(s.home, true), before)
    })
  }
  test('legacy discovered after managed install', s => {
    s.cli('apply')
    s.seed(true)
    assert.equal(s.selected().length, 2)
    const before = snapshot(s.home, true)
    s.cli('reject')
    const { id } = s.cli('apply', 'fast', true)
    s.cli('noop', 'fast', true)
    s.runtime()
    s.cli('apply', 'fast', false, 'rollback', id)
    assert.equal(snapshot(s.home, true), before)
  })
  test('same-build standalone install cannot be adopted, even when disabled', s => {
    s.standalone('install')
    s.inspect()
    const reject = replace => {
      for (const expect of ['blocked-preview', 'reject'])
        assert.equal(s.cli(expect, 'both', replace).error, 'plugin_conflict')
      s.cli('noop', 'fast', false, 'uninstall')
    }
    reject(false)
    put(join(s.legacy, 'plugin.json'), { name: old })
    assert.equal(s.selected().length, 2)
    reject(true)
    put(s.config, { plugins: { [current]: { enabled: false, extra: secret } } })
    assert.deepEqual(s.selected(), [old])
    reject(true)
    s.standalone('uninstall')
    const before = snapshot(s.home, true)
    for (const action of ['rollback', 'uninstall']) {
      const { id } = s.cli('apply', 'fast', true)
      s.cli('noop', 'fast', true)
      s.inspect()
      s.cli('apply', 'fast', false, action, id)
      assert.deepEqual(s.selected(), [old])
      assert.equal(snapshot(s.home, true), before)
    }
  })
  test('dual install with unmanaged candidate and handwritten routing', s => {
    s.seed(true)
    put(join(s.plugin, 'plugin.json'), { name: current, version: 'unknown' })
    put(join(s.plugin, 'rules/AGENTS.md'), secret)
    put(join(s.plugin, 'mcp_config.json'), { mcpServers: { fast: { command: current } } })
    assert.equal(s.selected().length, 2)
    s.cli('reject')
    s.cli('reject', 'fast', true)
  })
  test('handwritten target rule alone prevents takeover', s => {
    s.seed(true)
    put(join(s.plugin, 'rules/AGENTS.md'), secret)
    s.cli('reject', 'both', true)
  })
  for (const [name, value] of [
    ['invalid JSON', '{'],
    ['unknown plugins shape', { plugins: [] }],
    ['unknown enabled value', { plugins: { [old]: { enabled: 'false' } } }]
  ]) test(name, s => {
    s.seed(true)
    put(s.config, value)
    s.cli('blocked-preview', 'both', true)
    s.cli('reject', 'both', true)
  })
  test('interrupted migration and retry', s => recovery(s, true))
  for (const target of ['config', 'rules']) test('protect later edits to ' + target, s => {
    s.seed(true)
    const { id } = s.cli('apply', 'both', true)
    if (target === 'config') put(s.config, { ...json(s.config), later: secret })
    else fs.appendFileSync(join(s.plugin, 'rules/AGENTS.md'), secret)
    s.cli('reject', 'both', true)
    s.cli('reject', 'fast', false, 'uninstall')
    s.cli('reject', 'both', false, 'rollback', id)
  })
}
if (failures) process.exitCode = 1
