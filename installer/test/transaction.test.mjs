import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { spawnSync } from 'node:child_process'
import { execute } from '../transaction.mjs'

const hooks = '.codex/hooks.json'
const rules = '.codex/AGENTS.md'
const original = '{ "other":true, "enabled":false }'
const manifest = '.agent-fast-installer/manifest.json'
async function plan({ module, readFile }) {
  const changes = []
  for (const path of [hooks,rules]) {
    const before = await readFile(path)
    const doc = JSON.parse(before ?? '{}')
    if (!doc[module]) changes.push({ path,module,before,after:Buffer.from(JSON.stringify({ ...doc,[module]:true })) })
  }
  return { changes }
}

function setup(t) {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'tx-')))
  t.after(() => fs.rmSync(home,{ recursive:true,force:true }))
  const file = p => path.join(home,p)
  const read = p => fs.readFileSync(file(p),'utf8')
  const run = (opts = {},fn = plan) => execute({ action:'install',host:'codex',module:'fast',home,apply:true,...opts },fn)
  fs.mkdirSync(file('.codex'))
  fs.writeFileSync(file(hooks),original,{ mode:0o640 })
  return { home,file,read,run }
}

test('preview, doctor, both, repeat, partial uninstall and rollback',async t => {
  const { file,read,run } = setup(t)
  assert.equal((await run({ apply:false })).changes.length,2)
  assert.equal((await run({ action:'doctor' })).applied,false)
  assert.equal(fs.existsSync(file(manifest)),false)
  const first = await run({ module:'both' })
  assert.ok(first.id,JSON.stringify(first))
  assert.equal(JSON.stringify(first).includes('enabled'),false)
  assert.equal(fs.statSync(file(manifest)).mode & 0o777,0o600)
  assert.equal(fs.statSync(file(path.dirname(manifest))).mode & 0o777,0o700)
  assert.equal((await run({ module:'both' })).applied,false)
  const removal = await run({ action:'uninstall' })
  assert.deepEqual(JSON.parse(read(hooks)),{ other:true,enabled:false,docs:true })
  assert.ok((await run({ action:'rollback',id:removal.id })).ok)
  assert.ok(JSON.parse(read(hooks)).fast)
  assert.ok((await run({ action:'rollback',id:first.id })).ok)
  assert.equal(read(hooks),original)
  assert.equal(fs.statSync(file(hooks)).mode & 0o777,0o640)
  assert.equal(fs.existsSync(file(rules)),false)
  assert.equal((await run({ action:'rollback',id:first.id })).applied,false)
})

test('older transaction can be removed independently, later edits block all writes',async t => {
  const { file,read,run } = setup(t)
  const fast = await run()
  const docs = await run({ module:'docs' })
  assert.ok((await run({ action:'rollback',id:fast.id })).ok)
  assert.deepEqual(JSON.parse(read(hooks)),{ other:true,enabled:false,docs:true })
  fs.writeFileSync(file(rules),'private')
  const prior = read(hooks)
  const conflict = await run({ action:'rollback',id:docs.id })
  assert.match(conflict.error,/conflict/)
  assert.equal(read(hooks),prior)
  assert.equal(read(rules),'private')
})

test('preimages, traversal, foreign paths, links and unmanaged payloads',async t => {
  const { run,file,read } = setup(t)
  const payload = '.docs-harness/hooks/context_budget_hook.py'
  fs.mkdirSync(path.dirname(file(payload)),{ recursive:true })
  fs.writeFileSync(file(payload),'user')
  for (const p of ['../x','/etc/passwd','.ssh/config','.claude.json',hooks,payload]) {
    const result = await run({ module:'docs' },async () => ({ changes:[{ module:'docs',path:p,
      before:p === payload ? Buffer.from('user') : null,after:Buffer.from('new') }] }))
    assert.equal(result.ok,false,p)
  }
  assert.equal(read(payload),'user')
  assert.equal((await run({ action:'rollback',id:'../../x' })).ok,false)
  fs.symlinkSync(file(hooks),file(rules))
  assert.equal((await run()).ok,false)
  fs.renameSync(file('.codex'),file('outside'))
  fs.symlinkSync(file('outside'),file('.codex'))
  assert.equal((await run()).ok,false)
  assert.equal(read(hooks),original)
})

test('lock blocks concurrent writer and releases after planner error',async t => {
  const { run } = setup(t)
  let nested
  const failure = await run({},async () => {
    nested = await run()
    throw new Error('secret')
  })
  assert.match(nested.error,/lock/)
  assert.equal(failure.error.includes('secret'),false)
  assert.ok((await run()).ok)
})

test('second rename failure reverses first write',async t => {
  const { run,file,read } = setup(t)
  const rename = fs.renameSync
  t.mock.method(fs,'renameSync',(src,dest) => {
    if (dest === file(rules)) throw new Error('injected')
    return rename(src,dest)
  })
  assert.equal((await run()).ok,false)
  assert.equal(read(hooks),original)
  assert.equal(fs.existsSync(file(rules)),false)
  t.mock.restoreAll()
  assert.ok((await run()).ok)
})

test('process exit after rename, recovery on next apply',async t => {
  const { run,home,read } = setup(t)
  const child = spawnSync(process.execPath,['--input-type=module','-e',`
    import fs from 'node:fs'
    import { execute } from '${new URL('../transaction.mjs',import.meta.url)}'
    const hooks = '${hooks}', rules = '${rules}'
    ${plan}
    const rename = fs.renameSync
    fs.renameSync = (src,dst) => {
      rename(src,dst)
      if (dst.endsWith(hooks)) process.exit(71)
    }
    await execute({home:process.env.HOME,action:'install',host:'codex',module:'fast',apply:true},plan)
  `],{ env:{ HOME:home } })
  assert.equal(child.status,71,String(child.stderr))
  assert.notEqual(read(hooks),original)
  assert.match((await run({ apply:false })).error,/interrupted/)
  assert.equal((await run({ action:'uninstall' })).recovered,true)
  assert.equal(read(hooks),original)
})

test('tampering with inline backup prevents rollback',async t => {
  const { run,file,read } = setup(t)
  const { id } = await run()
  const prior = read(hooks)
  const doc = JSON.parse(read(manifest))
  const data = JSON.parse(doc.payload)
  data.base[hooks].data = Buffer.from('bad').toString('base64')
  doc.payload = JSON.stringify(data)
  fs.writeFileSync(file(manifest), JSON.stringify(doc))
  assert.match((await run({ action:'rollback',id })).error,/integrity/)
  assert.equal(read(hooks),prior)
})

test('different hosts share one script until the final uninstall',async t => {
  const { run,file } = setup(t)
  const script = '.docs-harness/hooks/plan_root_cause_hook.py'
  const planner = async ({ host,module,readFile }) => {
    const changes = []
    for (const path of [script,host === 'codex' ? rules : '.claude/settings.json']) {
      const before = await readFile(path)
      if (!before) changes.push({ path,module,before,after:Buffer.from('managed') })
    }
    return { changes }
  }
  for (const host of ['codex','claude']) assert.ok((await run({ host,module:'docs' },planner)).id)
  for (const host of ['codex','claude']) {
    assert.ok((await run({ host,module:'docs',action:'uninstall' },planner)).id)
    assert.equal(fs.existsSync(file(script)),host === 'codex')
  }
})

test('concurrent edit before second replacement survives abort',async t => {
  const { run,file,read } = setup(t)
  const rename = fs.renameSync
  t.mock.method(fs,'renameSync',(src,dst) => {
    rename(src,dst)
    if (dst === file(hooks)) fs.writeFileSync(file(rules),'external')
  })
  assert.match((await run()).error,/conflict/)
  assert.equal(read(hooks),original)
  assert.equal(read(rules),'external')
})
