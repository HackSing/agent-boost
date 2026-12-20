import fs from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { writeFakeCodexExecutable } from '../../packages/agent-fast/test/fake-codex.mjs'

const repo = fileURLToPath(new URL('../..', import.meta.url))
const cli = join(repo, 'installer/cli.mjs')
const read = p => fs.readFileSync(p, 'utf8')
const contract = JSON.parse(read(join(repo, 'contracts/shared.json'))).codex
const secret = 'PRIVATE_FIXTURE_9b41c8'
const emit = data => console.log(JSON.stringify(data))
function check(value, reason) {
  if (!value) throw new Error(reason)
}
function put(path, text, mode = 0o600) {
  fs.mkdirSync(dirname(path), { recursive: true })
  fs.writeFileSync(path, text, { mode })
}
function snapshot(dir, directories = true) {
  const entries = []
  function visit(p) {
    const s = fs.lstatSync(p)
    const folder = s.isDirectory()
    const content = folder ? null : s.isSymbolicLink() ? fs.readlinkSync(p)
      : createHash('sha256').update(fs.readFileSync(p)).digest('hex')
    if (!folder || directories) entries.push([p.slice(dir.length), s.mode, content])
    if (folder) for (const name of fs.readdirSync(p).sort()) visit(join(p, name))
  }
  visit(dir)
  return JSON.stringify(entries)
}

function sandbox(root, name) {
  const home = join(root, 'test home')
  const bin = join(root, 'bin')
  const outside = join(root, 'outside')
  const path = p => join(home, p)
  for (const p of [home, outside, bin]) fs.mkdirSync(p)
  fs.symlinkSync(process.execPath, join(bin, 'node'))
  const fake = writeFakeCodexExecutable(bin)
  put(join(bin, 'codex'), '#!/bin/sh\nexec node "$AGENT_FAST_CODEX_BIN" "$@"\n', 0o700)
  for (const host of ['claude', 'dsh', 'agy', 'antigravity', 'pi', 'qoder', 'zcode'])
    put(join(bin, host), '#!/bin/sh\nexit 97\n', 0o700)
  const env = {
    HOME: home, TMPDIR: root, PATH: bin + ':/usr/bin:/bin',
    CODEX_HOME: path('.codex'), AGENT_FAST_CODEX_BIN: fake,
    GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_COUNT: '1',
    GIT_CONFIG_KEY_0: 'core.hooksPath', GIT_CONFIG_VALUE_0: '/dev/null', GIT_ALLOW_PROTOCOL: 'file',
    npm_config_offline: 'true', npm_config_update_notifier: 'false', npm_config_cache: join(root, 'cache'),
    PYTHONDONTWRITEBYTECODE: '1', DOCS_HARNESS_SKIP_HOST_PLUGINS: '1'
  }
  function run(action, host, module, expected = 'change', entry = cli) {
    const apply = !['preview', 'inspect'].includes(expected)
    const reject = expected === 'reject'
    const target = action === 'rollback' ? ['--id', host] : ['--host', host, '--module', module]
    const before = snapshot(home)
    const guard = snapshot(outside)
    const args = [entry, action, ...target, '--home', home, '--json']
    if (apply) args.push('--apply')
    const r = spawnSync(process.execPath, args, { env, cwd: root, timeout: 30000, encoding: 'utf8' })
    check(!r.error && r.status !== null, 'process error or timeout')
    check(![r.stdout, r.stderr].some(s => s.includes(secret)), 'private content leaked')
    const same = before === snapshot(home)
    emit({ name, action, host: action === 'rollback' ? undefined : host, module, expected, exit: r.status, same })
    check(guard === snapshot(outside), 'outside modified')
    if (reject || !apply || expected === 'noop') check(same, 'unexpected home mutation')
    check((r.status !== 0) === reject, 'unexpected exit')
    let result
    try { result = JSON.parse(r.stdout) } catch { throw Error('invalid JSON output') }
    check(result?.action === action && result.ok === !reject && typeof result.applied === 'boolean'
      && Array.isArray(result.changes), 'wrong JSON envelope')
    if (reject || !apply) check(!result.applied, 'unexpected applied flag')
    if (action === 'doctor' && !reject) {
      check(result.trust === 'unverified' && result.loaded === 'not_queried'
        && result.runtime === 'untested', 'unverified host reported as active')
      check(Array.isArray(result.configuration) && result.configuration.some(c => c.present)
        && result.managed.includes('fast') && result.managed.includes('docs'), 'missing local diagnostics')
    }
    if (expected === 'noop') check(!result.changes.length, 'repeat planned changes')
    if (expected === 'preview' || expected === 'change') check(result.changes.length, 'empty change set')
    if (expected === 'change') check(!same && result.applied && typeof result.id === 'string'
      && result.id.trim(), 'missing mutation or transaction id')
    return result.id
  }
  return { root, home, outside, path, run }
}

let failures = 0
function test(name, fn) {
  const root = fs.realpathSync(fs.mkdtempSync('/tmp/host-lifecycle-'))
  try {
    fn(sandbox(root, name))
    emit({ name, pass: true })
  } catch (e) {
    failures++
    emit({ name, pass: false, reason: e.code || e.message.replaceAll(root, '<tmp>').replaceAll(secret, '<redacted>') })
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
}

function shared({ path }, host) {
  const codex = host === 'codex'
  const hooks = path(codex ? contract.file : '.claude/settings.json')
  const config = path(codex ? '.codex/config.toml' : '.claude.json')
  const rules = path(codex ? '.codex/AGENTS.md' : '.claude/CLAUDE.md')
  const original = { SessionStart: 'orca-start', Stop: 'third-party' }
  const groups = Object.fromEntries(Object.entries(original).map(([event, command]) =>
    [event, [{ hooks: [{ type: 'command', command }] }]]))
  put(hooks, JSON.stringify({ hooks: groups, env: { KEEP: secret } }))
  put(config, codex ? "[mcp_servers.other]\ncommand = 'third-party'\n"
    : '{"mcpServers":{"other":{"command":"third-party"}}}')
  put(rules, 'user instructions\n')
  function verify(fast, docs) {
    const data = JSON.parse(read(hooks))
    check(data.env.KEEP === secret, 'lost env')
    for (const [event, marker, active] of [
      ['SessionStart', 'hook-bridge.mjs', fast], ['Stop', 'plan_root_cause_hook.py', docs]
    ]) {
      const list = data.hooks[event].flatMap(g => g.hooks)
      check(list.length === 1 + Number(active) && list.some(h => h.command === original[event])
        && list.filter(h => h.command.includes(marker)).length === Number(active), event + ' ownership')
    }
    const cfg = read(config)
    if (codex) {
      for (const [event, active] of [['session_start', fast], ['stop', docs]]) {
        const key = hooks + ':' + event + ':1:0'
        const states = cfg.split(/^\s*\[/m).filter(section => section.includes(key))
        check(states.length === Number(active) && (!active || /trusted_hash\s*=\s*["'][^"']+/.test(states[0])),
          event + ' trust')
      }
    }
    check(cfg.includes('third-party') && cfg.includes('mcp-server.mjs') === fast, 'MCP ownership')
    check(read(rules).includes('user instructions') && read(rules).includes(contract.SessionStart) === fast, 'rules')
    check(fs.existsSync(path('.docs-harness/hooks/plan_root_cause_hook.py')) === docs, 'Stop script')
  }
  return { verify, hooks, config }
}

function matrix() {
  for (const host of ['codex', 'claude']) {
    for (const first of ['fast', 'docs']) test(host + '-' + first, s => {
      const { verify } = shared(s, host)
      const second = first === 'fast' ? 'docs' : 'fast'
      s.run('install', host, first, 'preview')
      s.run('install', host, first)
      verify(first === 'fast', first === 'docs')
      s.run('install', host, second)
      verify(true, true)
      s.run('install', host, 'both', 'noop')
      s.run('doctor', host, 'both', 'inspect')
      s.run('uninstall', host, first, 'preview')
      s.run('uninstall', host, first)
      verify(second === 'fast', second === 'docs')
      s.run('uninstall', host, second)
      verify(false, false)
    })
    test(host + '-rollback', s => {
      const { verify } = shared(s, host)
      const before = snapshot(s.home, false)
      const id = s.run('install', host, 'both')
      verify(true, true)
      s.run('rollback', id, undefined, 'preview')
      s.run('rollback', id)
      verify(false, false)
      // Private transaction history may remain outside host directories.
      const hostFiles = snap => JSON.stringify(JSON.parse(snap).filter(([p]) =>
        p.startsWith('/.' + host + '/') || p === '/.claude.json' || p.startsWith('/.docs-harness/hooks/')))
      check(hostFiles(before) === hostFiles(snapshot(s.home, false)), 'rollback bytes or modes')
    })
    test(host + '-edit', s => {
      const { hooks } = shared(s, host)
      const id = s.run('install', host, 'both')
      const data = JSON.parse(read(hooks))
      const hook = data.hooks.Stop.flatMap(g => g.hooks).find(h => h.command.includes('plan_root_cause_hook.py'))
      check(hook, 'missing managed handler')
      hook.command += ' --user-edit'
      put(hooks, JSON.stringify(data))
      s.run('rollback', id, undefined, 'reject')
      s.run('uninstall', host, 'docs', 'reject')
    })
  }
  for (const [host, file] of [['codex', contract.file], ['codex', '.codex/config.toml'],
    ['claude', '.claude/settings.json'], ['claude', '.claude.json'],
    ['antigravity', '.gemini/config/hooks.json'], ['dsh', '.dsh/cordis.patch.yml']]) {
    test('invalid-' + file, s => {
      put(s.path(file), '[broken' + secret)
      s.run('install', host, 'both', 'reject')
    })
  }
  for (const folder of [true, false]) test(folder ? 'linked-dir' : 'linked-file', s => {
    const target = join(s.outside, 'hooks.json')
    put(target, '{}')
    if (folder) fs.symlinkSync(s.outside, s.path('.codex'))
    else {
      fs.mkdirSync(s.path('.codex'))
      fs.symlinkSync(target, s.path(contract.file))
    }
    s.run('install', 'codex', 'both', 'reject')
  })
  test('unsafe-id', s => {
    put(join(s.outside, 'record'), secret)
    s.run('rollback', '../outside/record', undefined, 'reject')
  })
  test('disabled-session', s => {
    const { hooks, config } = shared(s, 'codex')
    const install = s.run('install', 'codex', 'fast')
    const installedHooks = read(hooks)
    const key = hooks + ':session_start:1:0'
    const original = read(config)
    const edited = original.replace(/enabled\s*=\s*true/g, 'enabled = false')
    check(edited !== original, 'no enabled flag')
    put(config, edited)
    s.run('install', 'codex', 'docs', 'reject')
    check(read(config) === edited, 'overwrote disabled SessionStart')
    // Use a real rollback to reset ownership, then seed an unmanaged install.
    put(config, original)
    s.run('rollback', install)
    put(hooks, installedHooks)
    put(config, edited)
    s.run('install', 'codex', 'docs')
    const sections = read(config).split(/^\s*\[/m).filter(t => t.includes(key))
    check(sections.length === 1 && /^enabled\s*=\s*false\s*$/m.test(sections[0]), 'SessionStart enabled')
  })
  test('disabled-stop', s => {
    const { hooks, config } = shared(s, 'codex')
    const key = hooks + ':stop:1:0'
    fs.appendFileSync(config, "[hooks.state.'" + key + "']\nenabled = false\n")
    s.run('install', 'codex', 'both')
    const sections = read(config).split(/^\s*\[/m).filter(t => t.includes(key))
    check(sections.length === 1 && /^enabled\s*=\s*false\s*$/m.test(sections[0]), 'Stop enabled')
  })
  test('dsh', s => {
    const patch = s.path('.dsh/cordis.patch.yml')
    put(patch, '# keep me\n- insert:\n    - id: other\n      name: third-party\n')
    function verify(fast, docs) {
      const yaml = read(patch)
      check(yaml.includes('# keep me') && yaml.includes('third-party'), 'lost YAML')
      for (const [id, file, active] of [['agent-fast-dsh', 'agent-fast/dsh-plugin.mjs', fast],
        ['docs-harness-stop-hook', 'docs-harness/stop-hook-plugin.mjs', docs]])
        check(yaml.split(id).length === 1 + Number(active) && yaml.includes('./' + file) === active
          && fs.existsSync(s.path('.dsh/' + file)) === active, id)
    }
    s.run('install', 'dsh', 'both')
    verify(true, true)
    s.run('install', 'dsh', 'both', 'noop')
    s.run('uninstall', 'dsh', 'fast')
    verify(false, true)
    s.run('uninstall', 'dsh', 'docs')
    verify(false, false)
  })
  test('antigravity', s => {
    const base = s.path('.gemini/config')
    const hooks = join(base, 'hooks.json')
    const config = join(base, 'config.json')
    put(config, '{"plugins":{"agy-fast":{"enabled":false},"other":{"enabled":true}}}')
    put(hooks, '{"other":{"enabled":false}}')
    function verify(fast, docs) {
      const data = JSON.parse(read(hooks))
      const plugins = JSON.parse(read(config)).plugins
      check(plugins['agy-fast'].enabled === false && plugins.other.enabled === true
        && data.other.enabled === false, 'changed other plugins or hooks')
      check(fs.existsSync(join(base, 'plugins/agent-fast/plugin.json')) === fast
        && !fs.existsSync(join(base, 'plugins/agy-fast')), 'plugin ownership')
      check(Boolean(data['plan-root-cause-challenge']?.Stop?.length) === docs, 'Stop registration')
    }
    s.run('install', 'antigravity', 'both')
    verify(true, true)
    s.run('install', 'antigravity', 'both', 'noop')
    s.run('uninstall', 'antigravity', 'docs')
    verify(true, false)
    s.run('uninstall', 'antigravity', 'fast')
    verify(false, false)
  })
  for (const [host, module, file] of [['pi', 'fast', '.pi/agent/skills/agent-fast/SKILL.md'],
    ['qoder', 'docs', '.qoder/settings.json'], ['zcode', 'docs', '.zcode/cli/config.json']]) {
    test(host, s => {
      const p = s.path(file)
      if (module === 'docs') put(p, '{"other":42}')
      s.run('install', host, module)
      if (module === 'docs') {
        const { hooks } = JSON.parse(read(p))
        const stop = (hooks.events ?? hooks).Stop
        check(stop.length === 1 && JSON.stringify(stop).includes('plan_root_cause_hook.py'), 'Stop')
      } else check(read(p).includes('agent-fast'), 'skill')
      s.run('install', host, module, 'noop')
      s.run('uninstall', host, module)
      if (module === 'docs') check(JSON.parse(read(p)).other === 42 && !read(p).includes('plan_root_cause_hook.py'), 'cleanup')
      else check(!fs.existsSync(p), 'skill left')
    })
  }
  for (const host of ['dsh', 'antigravity']) {
    for (const module of ['fast', 'docs']) test(host + '-single-' + module, s => {
      s.run('install', host, module, 'preview')
      const id = s.run('install', host, module)
      const docs = s.path('.docs-harness/hooks/plan_root_cause_hook.py')
      const fast = s.path(host === 'dsh' ? '.dsh/agent-fast/dsh-plugin.mjs'
        : '.gemini/config/plugins/agent-fast/plugin.json')
      check(fs.existsSync(docs) === (module === 'docs') && fs.existsSync(fast) === (module === 'fast'),
        'single-module selection')
      s.run('rollback', id)
      check(!fs.existsSync(docs) && !fs.existsSync(fast), 'single-module rollback')
    })
  }
  test('shared-stop-script', s => {
    const script = s.path('.docs-harness/hooks/plan_root_cause_hook.py')
    const first = s.run('install', 'dsh', 'docs')
    const contents = read(script)
    check((fs.statSync(script).mode & 0o777) === 0o755, 'script mode')
    s.run('install', 'claude', 'docs')
    s.run('rollback', first)
    check(read(script) === contents && read(s.path('.claude/settings.json')).includes('plan_root_cause_hook.py'),
      'other host lost shared Stop')
    const removed = s.run('uninstall', 'claude', 'docs')
    check(!fs.existsSync(script), 'orphaned Stop')
    s.run('rollback', removed)
    check(read(script) === contents && !fs.existsSync(s.path('.dsh/cordis.patch.yml')), 'undo uninstall')
  })
  test('legacy-stop', s => {
    const script = s.path('.docs-harness/hooks/plan_root_cause_hook.py')
    put(script, secret)
    s.run('install', 'claude', 'both', 'reject')
    s.run('uninstall', 'claude', 'both', 'noop')
    put(script, read(join(repo, 'packages/docs-harness/scripts/plan_root_cause_hook.py')), 0o600)
    const before = snapshot(dirname(script))
    s.run('install', 'claude', 'docs')
    s.run('uninstall', 'claude', 'docs')
    check(snapshot(dirname(script)) === before, 'claimed matching old script')
  })
  test('legacy-fast', s => {
    const rules = s.path('.claude/CLAUDE.md')
    put(rules, '<!-- agent-fast:start -->\n' + secret + '\n<!-- agent-fast:end -->\n')
    s.run('install', 'claude', 'fast', 'reject')
    fs.unlinkSync(rules)
    const command = 'node "/old/hook-bridge.mjs" session-start --host claude --tag agent-fast-session-start'
    put(s.path('.claude/settings.json'), JSON.stringify({hooks:{SessionStart:[{hooks:[{type:'command',command}]}]}}))
    s.run('install', 'claude', 'both', 'reject')
    s.run('uninstall', 'claude', 'fast', 'noop')
  })
  test('missing-docs-payload', s => {
    // Only alter a disposable copy. Keep the real entry and sibling packages.
    const copy = join(s.root, 'copy')
    for (const item of ['installer', 'package.json', 'packages']) {
      fs.cpSync(join(repo, item), join(copy, item), { recursive: true,
        filter: p => !fs.lstatSync(p).isSymbolicLink() && !p.endsWith('/.git') })
    }
    s.run('install', 'claude', 'both', 'preview', join(copy, 'installer/cli.mjs'))
    fs.unlinkSync(join(copy, 'packages/docs-harness/scripts/plan_root_cause_hook.py'))
    s.run('install', 'claude', 'both', 'reject', join(copy, 'installer/cli.mjs'))
  })
}

function selfCheck() {
  test('runner-only', s => {
    const probe = join(s.root, 'probe.mjs')
    function fixture(code) {
      put(probe, `import fs from 'node:fs'
        const home = process.argv[process.argv.indexOf('--home')+1]
        if (process.env.HOME !== home || process.env.NODE_OPTIONS || process.env.GIT_CONFIG_NOSYSTEM !== '1'
          || process.env.npm_config_update_notifier !== 'false' || !fs.existsSync(process.env.AGENT_FAST_CODEX_BIN))
          process.exit(9)
        const applied = process.argv.includes('--apply')
        ${code}
        console.log(JSON.stringify({ action:'install', ok:true, applied, changes:[{}], id:'fixture' }))`)
    }
    fixture("if (applied) fs.writeFileSync(home+'/ok','ok')")
    const preview = () => s.run('install', 'codex', 'fast', 'preview', probe)
    preview()
    s.run('install', 'codex', 'fast', 'change', probe)
    for (const [code, reason] of [
      ["fs.mkdirSync(home+'/extra')", 'unexpected home mutation'],
      ["fs.writeFileSync(home+'/../outside/leak','x')", 'outside modified'],
      [`console.error('${secret}')`, 'private content leaked'],
      ["console.log('noise')", 'invalid JSON output']
    ]) {
      fixture(code)
      let caught
      try { preview() } catch (e) { caught = e.message }
      check(caught === reason, 'missed ' + reason)
    }
  })
}

check(Number(process.versions.node.split('.')[0]) >= 20, 'Node 20+ required')
if (process.argv.length === 3 && process.argv[2] === '--self-test') selfCheck()
else if (process.argv.length !== 2 || !fs.existsSync(cli)) {
  emit({ error: 'Usage: node integration/host-lifecycle/run.mjs [--self-test]. Product requires installer/cli.mjs.' })
  process.exitCode = 2
} else matrix()
if (failures) process.exitCode = 1
