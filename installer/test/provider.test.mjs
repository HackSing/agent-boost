import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { join, dirname } from 'node:path'
import { tmpdir } from 'node:os'
import { main } from '../cli.mjs'

const config = 'config.json'
const second = 'plugins/config.json'
const old = 'plugins/agy-fast/'
const next = 'plugins/agent-fast/'
const local = 'rules/AGENTS.local.md'
const flag = '--replace-agy-fast'
const custom = '<!-- docs-harness:managed-host-rule:agy-fast-local -->\r\nprivate instructions\r\n'
function fixture(t) {
  const home = fs.realpathSync(fs.mkdtempSync(join(tmpdir(),'provider-')))
  t.after(() => fs.rmSync(home,{ recursive:true,force:true }))
  const file = p => join(home,'.gemini/config',p)
  const put = (p,data) => {
    fs.mkdirSync(dirname(file(p)),{ recursive:true })
    fs.writeFileSync(file(p),data)
  }
  async function run(action, target, ...flags) {
    const args = action === 'rollback' ? ['--id', target] : ['--host','antigravity','--module',target]
    const { output } = await main([action,...args,...flags,'--home',home,'--json'])
    assert(!output.includes('private instructions'))
    return JSON.parse(output)
  }
  return { home, run, put, file, read:p => fs.readFileSync(file(p),'utf8'), has:p => fs.existsSync(file(p)) }
}

for (const first of ['docs','fast']) test('explicit switch then remove ' + first + ' and restore', async t => {
  const { home, run, put, read, has } = fixture(t)
  const original = '{ "plugins":{"agy-fast":{"enabled":true,"x":1},"agent-fast":{"enabled":true},"other":{}} }'
  put(config,original)
  put(old+'plugin.json','{"name":"agy-fast"}')
  put(old+local,custom)
  assert.equal((await run('install','both','--apply')).error,'legacy_active')
  const preview = await run('install','both',flag)
  assert.ok(preview.changes.some(c => c.path.endsWith(local)))
  assert.deepEqual(fs.readdirSync(home),['.gemini'])
  assert.equal(read(config),original)
  assert(!has(next))
  const installed = await run('install','both',flag,'--apply')
  assert.ok(installed.id)
  assert.deepEqual(installed.changes,preview.changes)
  assert.deepEqual(JSON.parse(read(config)).plugins,{'agy-fast':{enabled:false,x:1},'agent-fast':{enabled:true},other:{}})
  assert.equal(read(next+local),custom)
  assert.equal(JSON.parse(read(next+'hooks.json'))['agent-fast-snapshot'].SessionStart.length,1)
  assert.deepEqual(Object.keys(JSON.parse(read(next+'mcp_config.json')).mcpServers),['fast'])
  assert.deepEqual((await run('install','both',flag,'--apply')).changes,[])
  const removal = await run('uninstall',first,'--apply')
  assert.ok(removal.id)
  assert.equal(has(next+local),first !== 'fast')
  assert.equal(has('hooks.json'),first !== 'docs')
  assert.equal(read(config) === original,first === 'fast')
  assert.ok((await run('rollback',removal.id,'--apply')).applied)
  assert.equal(read(next+local),custom)
  assert.ok((await run('rollback',installed.id,'--apply')).applied)
  assert.equal(read(config),original)
  assert.equal(read(old+local),custom)
  assert(has(old+'plugin.json'))
  assert(!has(next+'plugin.json'))
})

test('upgrade prior managed Fast and undo only upgrade',async t => {
  const { run, put, read, has } = fixture(t)
  const original = '{"agy-fast":{"enabled":false},"agent-fast":{"enabled":false}}'
  put(second,original)
  put(old+local,custom)
  const initial = await run('install','fast','--apply')
  assert.ok(initial.id)
  assert.equal(read(second),original)
  assert(!has(next+local))
  const upgrade = await run('install','both',flag,'--apply')
  assert.ok(upgrade.id)
  assert.equal(JSON.parse(read(second))['agent-fast'].enabled,true)
  assert.deepEqual(JSON.parse(read(config)).plugins,JSON.parse(read(second)))
  assert.ok((await run('rollback',upgrade.id,'--apply')).applied)
  assert.equal(read(second),original)
  assert(!has(config))
  assert(has(next+'plugin.json'))
  assert(!has(next+local))
  assert(!has('hooks.json'))
  assert.ok((await run('rollback',initial.id,'--apply')).applied)
})

test('unknown or conflicting state and foreign edits fail closed', async t => {
  const { run, put, has, read, file } = fixture(t)
  const install = () => run('install','fast',flag,'--apply')
  for (const doc of ['{"plugins":null}','{"plugins":{},"plugins":{}}','{"plugins":{"agy-fast":{"enabled":0}}}']) {
    put(config,doc)
    assert.equal((await install()).error,'ambiguous_plugins')
  }
  put(config,'{"plugins":{"agy-fast":{"enabled":true}}}')
  put(second,'{"agy-fast":{"enabled":false}}')
  assert.equal((await install()).error,'ambiguous_plugins')
  put(second,'{}')
  put('hooks.json','{"agy-fast":{"SessionStart":[{}]}}')
  assert.equal((await install()).error,'duplicate_provider')
  put('hooks.json','{}')
  put(old+local,custom)
  put(next+local,'existing')
  assert.equal((await install()).error,'local_rules_conflict')
  assert.equal(read(next+local),'existing')
  assert(!has(next+'plugin.json'))
  fs.unlinkSync(file(next+local))
  const installed = await install()
  assert.ok(installed.id)
  put(next+local,'edited')
  for (const result of [await install(),await run('uninstall','fast','--apply'),await run('rollback',installed.id,'--apply')])
    assert.equal(result.error,'managed_file_changed')
  assert.equal(read(next+local),'edited')
})

test('scope and implicit legacy activation', async t => {
  const { run, put, has } = fixture(t)
  for (const args of [['install','docs'],['uninstall','fast'],['doctor','both']])
    assert.equal((await run(...args,flag)).error,'invalid_option')
  put(old+'plugin.json','{}')
  assert.equal((await run('install','fast')).error,'legacy_active')
  assert.ok((await run('install','docs','--apply')).applied)
  assert(!has(config))
})

test('audit includes unchanged files and rejects extra entries alongside personal rules',async t => {
  const { run, put, file, has } = fixture(t)
  put(old+local,custom)
  put(next+'dist/unexpected.mjs','throw new Error("never run")')
  const install = () => run('install','fast',flag,'--apply')
  assert.equal((await install()).error,'audit_failed')
  assert(!has(config))
  fs.unlinkSync(file(next+'dist/unexpected.mjs'))
  fs.symlinkSync(file(old+local),file(next+'dist/unexpected.mjs'))
  assert.equal((await install()).error,'audit_failed')
  assert(!has(next+local))
})

test('real transaction audits final planner bytes before committing',async t => {
  const { home, has, put } = fixture(t)
  const { execute } = await import('../transaction.mjs')
  const { planInstall } = await import('../planner.mjs')
  put(old+local,custom)
  const result = await execute({home,host:'antigravity',module:'fast',action:'install',
    apply:true,replaceAgyFast:true},async options => {
    const plan = await planInstall(options)
    plan.changes.find(c => c.path.endsWith('mcp-server.mjs')).after = Buffer.from('throw new Error("never run")')
    return plan
  })
  assert.equal(result.error,'audit_failed')
  assert(!has(config))
  assert(!has(next))
})

test('restoring migration rechecks standalone registrations and preimages',async t => {
  const { run, put, has } = fixture(t)
  put(old+local,custom)
  assert.ok((await run('install','fast',flag,'--apply')).id)
  const removal = await run('uninstall','fast','--apply')
  const restore = () => run('rollback',removal.id,'--apply')
  put('mcp_config.json','{"mcpServers":{"fast":{}}}')
  assert.equal((await restore()).error,'duplicate_provider')
  put('mcp_config.json','{}')
  put(next+local,'manual')
  assert.equal((await restore()).error,'managed_file_changed')
  assert(!has(next+'plugin.json'))
})

const workflow = 'rules/docs-harness-workflow.md'
const previous = fs.readFileSync(new URL('./fixtures/antigravity-fa43577.txt',import.meta.url),'utf8')
test('only exact previous routing may be replaced and rollback restores it',async t => {
  const { run, put, read, has } = fixture(t)
  put(next+'rules/AGENTS.md',previous + 'my edit')
  assert.equal((await run('install','both',flag,'--apply')).error,'plugin_conflict')
  put(next+'rules/AGENTS.md',previous)
  put(workflow,'my workflow')
  assert.equal((await run('install','both',flag,'--apply')).error,'workflow_conflict')
  assert.equal(read(workflow),'my workflow')
  assert.equal(read(next+'rules/AGENTS.md'),previous)
  const migration = await run('install','fast',flag,'--apply')
  assert.ok(migration.id)
  assert.match(read(next+'rules/AGENTS.md'),/300 lines/)
  assert.ok((await run('rollback',migration.id,'--apply')).applied)
  assert.equal(read(next+'rules/AGENTS.md'),previous)
  assert(!has(next+'plugin.json'))
})

test('upgrade a Docs transaction predating workflow, then undo both changes',async t => {
  const { home, run, put, read, has } = fixture(t)
  const { execute } = await import('../transaction.mjs')
  const { planInstall } = await import('../planner.mjs')
  const docs = await execute({home,host:'antigravity',module:'docs',action:'install',apply:true},
    opts => planInstall({...opts,skipWorkflow:true}))
  assert.ok(docs.id)
  assert(!has(workflow))
  const original = read('hooks.json')
  put(old+local,custom)
  const migration = await run('install','both',flag,'--apply')
  assert.ok(migration.id)
  assert.match(read(workflow),/300/)
  assert.equal(read(next+local),custom)
  assert.ok((await run('rollback',migration.id,'--apply')).applied)
  assert.equal(read('hooks.json'),original)
  assert(!has(workflow))
  assert(!has(next+'plugin.json'))
})

test('Docs templates with or without marker remain only in legacy location',async t => {
  const { run, put, read, has } = fixture(t)
  const { execFileSync } = await import('node:child_process')
  const { fileURLToPath } = await import('node:url')
  const scripts = fileURLToPath(new URL('../../packages/docs-harness/scripts/',import.meta.url))
  const [marked,seed] = JSON.parse(execFileSync('python3',['-ISB','-c',[
    'import sys, json','sys.path.insert(0,sys.argv[1])','import host_plugins as p',
    'print(json.dumps([p.AGY_FAST_LOCAL_RULE_CONTENT,p._UNMANAGED_SEED_NORMALIZED]))'
  ].join('\n'),scripts]))
  for (const value of [marked,seed.replaceAll('\n','\r\n')]) {
    put(old+local,value)
    const applied = await run('install','both',flag,'--apply')
    assert.ok(applied.id)
    assert.equal(read(old+local),value)
    assert(!has(next+local))
    assert(has(workflow))
    assert.ok((await run('rollback',applied.id,'--apply')).applied)
  }
})

test('an identical unowned fragment cannot complete a managed plugin', async t => {
  const source = fixture(t)
  assert.ok((await source.run('install','fast','--apply')).applied)
  const { run, put, read, has } = fixture(t)
  const path = next + 'hooks.json'
  const fragment = source.read(path)
  put(path,fragment)
  for (const flags of [[], [flag]]) {
    assert.equal((await run('install','fast',...flags,'--apply')).error,'plugin_conflict')
    assert.equal(read(path),fragment)
    assert(!has(next+'plugin.json'))
    assert(!has(config))
  }
})
