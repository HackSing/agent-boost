import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

const cli = fileURLToPath(new URL('../cli.mjs', import.meta.url))
const event = { v: 'docs-harness/usage-event/v1', event: 'cmd.invoke', command: 'assets-check',
  ts: '2024-01-31T16:00:00Z', result: 'passed', duration_ms: 20, exit_code: 0, warnings: 2 }
const row = change => JSON.stringify({ ...event, ...change }) + '\n'

function setup(t) {
  const root = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), 'metrics-')))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const home = join(root, 'user')
  fs.mkdirSync(home, { mode: 0o700 })
  const projects = []
  const dir = join(home, '.agent-fast-downstreams')
  const file = join(dir, 'projects.json')
  function add(name, group = null, enabled = true) {
    const path = join(root, name)
    projects.push({ name, group, path })
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
    fs.writeFileSync(file, JSON.stringify({ version: 1, projects }), { mode: 0o600 })
    const docs = join(path, '.docs-harness')
    const usage = join(docs, 'usage')
    fs.mkdirSync(usage, { recursive: true })
    fs.writeFileSync(join(docs, 'config.json'), JSON.stringify({ usage_log: { enabled }, secret: 'PRIVATE' }))
    return usage
  }
  function run(args, status = 0, HOME = home, TZ = 'Asia/Taipei') {
    const r = spawnSync(process.execPath, [cli, ...args.split(' ')],
      { cwd: root, env: { HOME, TZ }, encoding: 'utf8', timeout: 5000 })
    assert.equal(r.status, status, r.stderr)
    assert.ok(!(r.stdout+r.stderr).includes(root))
    assert.doesNotMatch(r.stdout+r.stderr, /PRIVATE/)
    return r.stdout
  }
  const json = args => JSON.parse(run(args + ' --json'))
  function snapshot() {
    return fs.readdirSync(root, { recursive: true }).sort().map(f => {
      const path = join(root, f)
      const s = fs.lstatSync(path)
      return [f, s.mtimeMs, s.isFile() && fs.readFileSync(path).toString('hex')]
    })
  }
  return { add, run, json, root, file, snapshot }
}

test('空清单、多用户、无写入、选项和清单错误', t => {
  const { add, run, json, root, file, snapshot } = setup(t)
  const before = snapshot()
  assert.equal(json('overview').projects.length, 0)
  assert.deepEqual(snapshot(), before)
  add('sample')
  const second = join(root, 'second')
  fs.mkdirSync(second, { mode: 0o700 })
  assert.match(run('overview', 0, second), /未登记/)
  assert.deepEqual(fs.readdirSync(second), [])
  assert.equal(json('overview --days 30').range.start, json('overview').range.start)
  run('overview --days 7')
  for (const args of ['project PRIVATE','overview --group PRIVATE','overview --days 8',
    'overview --all --days 7','overview --from 2024-02-30 --to 2024-03-01',
    'overview --to 2024-01-01','overview --all --all','overview --PRIVATE']) run(args, 2)
  fs.writeFileSync(file, 'PRIVATE')
  run('overview --json', 2)
})

test('按事件时刻跨月、重复计数、分组、退出分层、全局重算和隐私', t => {
  const { add, run, json, snapshot } = setup(t)
  const a = add('alpha', 'red')
  const b = add('beta', 'blue', false)
  fs.writeFileSync(join(a,'2024-01.jsonl'), row({ ts:'2024-01-31T15:59:59Z' }) + row() + row())
  fs.writeFileSync(join(a,'2024-02.jsonl'),
    row({ ts:'2024-02-01T08:00:00+08:00', result:'failed', duration_ms: 40, exit_code: 2 }) +
    row({ ts:'2024-02-01T16:00:00Z', flags:{ strict:true } }) +
    row({ result:'error', flags:{ fast:true }, duration_ms:null, exit_code:null }) +
    row({ command:'PRIVATE', action:'PRIVATE', result:'PRIVATE', flags:{ status:'PRIVATE' }, duration_ms:10 }))
  fs.writeFileSync(join(b,'2024-02.jsonl'), row({ duration_ms: 700, flags:{fast:false,strict:false} }))
  const before = snapshot()
  const args = 'overview --from 2024-02-01 --to 2024-02-01'
  const data = json(args)
  assert.deepEqual(json(args), data)
  assert.doesNotMatch(JSON.stringify(data), /alpha|beta|"red"|blue/)
  const s = data.summary
  assert.equal(s.n, 6)
  assert.equal(s.activeDays, 1)
  assert.equal(s.assets.rate, .75)
  assert.equal(s.assets.n, 5)
  assert.equal(s.latencyMs.all.median, 20)
  assert.equal(s.latencyMs.all.p95, 700)
  assert.equal(s.latencyMs.nonzero.median, 40)
  assert.equal(s.commands[0].daily[0].n, 3)
  assert.equal(s.commands[0].mode, '未知')
  assert.equal(s.commands.find(c => c.mode === 'fast').assets.rate, null)
  assert.equal(data.projects[1].source.logging, '关闭')
  assert.equal(json(args+' --group blue').projects[0].id, 'P2')
  assert.equal(json('project alpha --all --include-names').projects[0].name, 'alpha')
  assert.equal(json('project alpha --all').summary.activeDays, 3)
  assert.match(run('project alpha --all'), /strict/)
  assert.deepEqual(snapshot(), before)
})

test('隔离坏行、未知版本、截断行、不可信链接、缺目录和区间缺失', { skip: process.platform === 'win32' }, t => {
  const { add, json, root } = setup(t)
  const usage = add('bad')
  fs.writeFileSync(join(usage,'2024-01.jsonl'), 'x\n'+row({ v:'PRIVATE' })+row({ ts:'bad' })+'x'.repeat(70000)+'\n{')
  const good = add('good')
  const src = join(good,'2024-01.jsonl')
  fs.writeFileSync(src, row())
  fs.symlinkSync(src, join(usage,'2024-02.jsonl'))
  fs.writeFileSync(join(usage,'PRIVATE.jsonl'), row())
  const dir = add('link')
  fs.rmdirSync(dir)
  fs.symlinkSync(good, dir)
  add('empty')
  add('gone')
  fs.rmSync(join(root,'gone'), {recursive:true})
  const r = json('overview --all')
  assert.equal(r.summary.n, 1)
  assert.deepEqual(r.projects.map(p => p.state), ['无有效样本','有样本','不安全链接或类型','未记录','目录缺失'])
  assert.deepEqual(Object.values(r.projects[0].source.issues).sort(), [1,1,1,1,2])
  assert.equal(json('project good --from 2024-03-01 --to 2024-03-31').projects[0].state,'区间无样本')
  fs.chmodSync(src, 0)
  if (process.getuid()) assert.equal(json('project good --all').projects[0].source.issues['无权限'],1)
})

test('拒绝硬链接、配置链接和祖先目录替换，保留其他可读历史', { skip: process.platform === 'win32' }, t => {
  const { add, json, root } = setup(t)
  const a = add('one')
  const b = add('two')
  const c = add('three')
  const outside = join(root,'outside')
  fs.writeFileSync(outside, row())
  fs.linkSync(outside,join(a,'2024-01.jsonl'))
  const config = join(b,'..','config.json')
  fs.unlinkSync(config)
  fs.symlinkSync(outside,config)
  fs.writeFileSync(join(b,'2024-01.jsonl'), row().repeat(19)+row({duration_ms: 2000}))
  fs.rmSync(join(c,'../..'), { recursive:true })
  fs.symlinkSync(join(root,'two'),join(root,'three'))
  const r = json('overview --all')
  assert.equal(r.projects[0].source.issues['不安全链接或类型'],1)
  assert.equal(r.projects[1].source.logging,'不安全链接或类型')
  assert.equal(r.projects[2].state,'不安全链接或类型')
  assert.deepEqual(r.summary.latencyMs.all,{n:20,small:false,median:20,p95:20})
})
