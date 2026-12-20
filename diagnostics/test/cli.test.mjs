import assert from 'node:assert/strict'
import { test, after } from 'node:test'
import { mkdtempSync, mkdirSync, symlinkSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { main } from '../cli.mjs'

const root = realpathSync(mkdtempSync(join(tmpdir(), 'diagnose-')))
after(() => rmSync(root, { recursive: true, force: true }))
const target = join(root, '项目 A')
const home = join(root, 'home')
mkdirSync(target)
mkdirSync(home)
symlinkSync(root, join(root, 'link'))
const args = ['--target', target]
const ok = { status: 'ok', exitCode: 0, truncated: false, warnings: [], data: { count: 3 } }
const load = result => async () => async () => result

async function invoke(argv, hooks = {}, json = true) {
  const lines = []
  const code = await main(json ? [...argv, '--json'] : argv, {
    fast: load({ snapshot: ok, host: ok }), docs: load({ assets: ok, knowledge: ok }),
    ...hooks, write: line => lines.push(line)
  })
  assert.equal(lines.length, 1)
  return { code, report: json ? JSON.parse(lines[0]) : lines[0] }
}

test('reject bad paths and flags before loading collectors', async () => {
  let loaded = false
  const trap = () => { loaded = true }
  for (const argv of [[], ...['.', '/', home + '/../home', root + '/link', root + '/link/home',
    root + '/missing'].map(path => ['--target', path]),
    ...[['--host', 'codex'], ['--home', home], ['--host', 'claude', '--home', home],
      ['--query', ' '], ['--query', '--apply'], ['--query', '汉'.repeat(1400)],
      ['--apply'], ['install'], ['--module', 'fast'], ['--json'], args, ['--help']
    ].map(extra => [...args, ...extra])]) {
    const { code, report } = await invoke(argv, { fast: trap, docs: trap })
    assert.equal(code, 2)
    assert.equal(report.reason, 'invalid_arguments')
    assert.ok(!JSON.stringify(report).includes(root))
  }
  assert.equal(loaded, false)
})

test('scope inputs and limits to each collector', async () => {
  for (const withHome of [false, true]) for (const search of [false, true]) {
    const seen = []
    const capture = result => async () => async options => { seen.push(options); return result }
    const argv = [...args, ...(withHome ? ['--host', 'codex', '--home', home] : []),
      ...(search ? ['--query', '检查 文档'] : [])]
    const { code, report } = await invoke(argv, {
      fast: capture({ snapshot: ok, host: ok }), docs: capture({ assets: ok, knowledge: ok })
    })
    const common = { target, timeoutMs: 10000, maxBytes: 65536 }
    assert.deepEqual(seen, [
      { ...common, host: withHome ? 'codex' : undefined, home: withHome ? home : undefined },
      { ...common, query: search ? '检查 文档' : undefined }
    ])
    assert.equal(code, 0)
    assert.equal(report.version, 1)
    assert.equal(report.status, 'ok')
    assert.equal(report.components.host.status, withHome ? 'ok' : 'skipped')
    assert.equal(report.components.knowledge.status, search ? 'ok' : 'skipped')
    assert.equal(report.components.assets.source, 'docs-harness/assets')
  }
})

test('missing modules degrade independently and never fake success', async () => {
  const missing = () => { throw Object.assign(new Error('private'), { code: 'ERR_MODULE_NOT_FOUND' }) }
  for (const key of ['docs', 'fast']) {
    const { code, report } = await invoke(args, { [key]: missing })
    assert.equal(code, 0)
    assert.equal(report.status, 'degraded')
    assert.equal(report.components[key === 'docs' ? 'assets' : 'snapshot'].status, 'unavailable')
    assert.ok(!JSON.stringify(report).includes('private'))
  }
  assert.equal((await invoke(args, { fast: missing, docs: missing })).code, 1)
})

test('preserve actual exits and evidence without exception or stderr leaks', async () => {
  for (const status of ['timeout', 'invalid_json', 'error']) {
    const result = { ...ok, status, exitCode: 7, truncated: true, stderr: 'private' }
    const { code, report } = await invoke(args, {
      fast: async () => async () => { throw new Error('private') }, docs: load({ assets: result })
    })
    assert.equal(code, 1)
    assert.equal(report.status, 'error')
    const { assets, snapshot } = report.components
    assert.equal(snapshot.status, 'error')
    assert.equal(assets.exitCode, 7)
    assert.equal(assets.status, status)
    assert.equal(assets.truncated, true)
    assert.deepEqual(assets.data, ok.data)
    assert.ok(!JSON.stringify(report).includes('private'))
  }
})

test('reject malformed and oversized successes without losing sibling evidence', async () => {
  for (const snapshot of [undefined, {}, { ...ok, data: NaN }, { ...ok, exitCode: 8 }, { ...ok, data: null },
    { ...ok, truncated: true }, { ...ok, data: '文'.repeat(23000) }]) {
    const { code, report } = await invoke([...args, '--host', 'codex', '--home', home],
      { fast: load({ snapshot, host: ok }) })
    assert.equal(code, 1)
    assert.equal(report.components.snapshot.status, 'error')
    assert.equal(report.components.host.status, 'ok')
    assert.ok(JSON.stringify(report).length < 2048)
  }
})

test('deduplicate warnings and keep untrusted text out of terminal output', async () => {
  const item = { ...ok, warnings: ['private', 'private'] }
  const hooks = { fast: load({ snapshot: item }), docs: load({ assets: item }) }
  const { report } = await invoke(args, hooks)
  assert.deepEqual(report.components.assets.warnings, ['private'])
  assert.equal(report.status, 'degraded')
  const text = (await invoke(args, hooks, false)).report
  assert.match(text, /共 1 条/)
  assert.doesNotMatch(text, /private|Codex|知识检索/)
})
