import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { hostsReport } from '../hosts.mjs'

const cli = fileURLToPath(new URL('../cli.mjs', import.meta.url))
const HAS_SQLITE = Boolean(typeof process.getBuiltinModule === 'function' && process.getBuiltinModule('node:sqlite')?.DatabaseSync)

function makeFixture(t) {
  const root = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), 'metrics-hosts-')))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const home = join(root, 'home')
  const appData = join(root, 'appdata')
  fs.mkdirSync(home, { recursive: true })
  fs.mkdirSync(appData, { recursive: true })
  return { root, home, appData }
}

function writeJsonl(path, rows) {
  fs.mkdirSync(join(path, '..'), { recursive: true })
  fs.writeFileSync(path, rows.map(r => JSON.stringify(r)).join('\n') + '\n', 'utf8')
}

test('hosts 聚合 Antigravity（含未归属单列与前缀拆分）、Hooks 异常类型及隐私匿名化', t => {
  const { home, appData } = makeFixture(t)
  const conv1 = join(home, '.gemini', 'antigravity', 'brain', 'c1', '.system_generated', 'logs', 'transcript.jsonl')
  const conv2 = join(home, '.gemini', 'antigravity', 'brain', 'c2', '.system_generated', 'logs', 'transcript.jsonl')
  writeJsonl(conv1, [
    { type: 'SYSTEM_MESSAGE', created_at: '2026-12-21T06:00:00Z', content: 'Workspace: D:\\Project\\secret-app' },
    {
      type: 'PLANNER_RESPONSE',
      created_at: '2026-12-21T06:01:00Z',
      model: 'gemini-test',
      input_tokens: 100,
      output_tokens: 20,
      cache_read_tokens: 900,
      tool_calls: [{ name: 'mcp_agent-fast_fast_batch_search' }, { name: 'mcp_agy-fast_fast_run_checks' }]
    }
  ])
  writeJsonl(conv2, [
    {
      type: 'PLANNER_RESPONSE',
      created_at: '2026-12-21T06:02:00Z',
      model: 'gemini-test',
      input_tokens: 50,
      output_tokens: 10,
      cache_read_tokens: 150,
      tool_calls: [{ name: 'read_file' }]
    }
  ])
  writeJsonl(join(home, '.docs-harness', 'logs', 'pre-tool-hook.jsonl'), [
    { ts: '2026-12-21T06:01:00Z', decision: 'pass', reason_code: 'not_delivery_command', duration_ms: 4 }
  ])
  writeJsonl(join(home, '.docs-harness', 'logs', 'stop-hook.jsonl'), [
    { ts: '2026-12-21T06:01:30Z', decision: 'pass', reason_code: 'no_trigger', duration_ms: 5 },
    { ts: '2026-12-21T06:02:30Z', decision: 'pass', reason_code: 'runtime_error', error_type: 'OSError', duration_ms: 1000 }
  ])

  const range = { timeZone: 'Asia/Taipei', start: '2026-12-20T16:00:00.000Z', endExclusive: '2026-12-21T16:00:00.000Z' }
  const anon = hostsReport(range, false, { homeDir: home, appDataDir: appData })
  assert.equal(anon.antigravity.activeConversations, 2)
  assert.equal(anon.antigravity.mappedConversations, 1)
  assert.equal(anon.antigravity.unmappedConversations, 1)
  assert.equal(anon.antigravity.unmappedShare, 0.5)
  assert.equal(anon.antigravity.inputTokens, 150)
  assert.equal(anon.antigravity.outputTokens, 30)
  assert.equal(anon.antigravity.cacheReadTokens, 1050)
  assert.equal(anon.antigravity.fastToolPrefixes.agentFast, 1)
  assert.equal(anon.antigravity.fastToolPrefixes.agyFast, 1)
  assert.equal(anon.antigravity.byWorkspace.some(w => w.workspace === '(未归属项目)'), true)
  assert.doesNotMatch(JSON.stringify(anon), /secret-app/)

  const named = hostsReport(range, true, { homeDir: home, appDataDir: appData })
  assert.equal(named.antigravity.byWorkspace.some(w => w.workspace === 'secret-app'), true)

  assert.equal(anon.hooks.preToolUse.n, 1)
  assert.equal(anon.hooks.stop.n, 2)
  assert.deepEqual(anon.hooks.stop.errorTypes, { OSError: 1 })
  assert.equal(anon.docsHarness.discoveryMode, 'empty')

  const localAppData = join(home, 'localappdata')
  fs.mkdirSync(join(localAppData, 'agent-fast'), { recursive: true })
  fs.writeFileSync(join(localAppData, 'agent-fast', 'stats-config.json'), JSON.stringify({ version: 1, enabled: true }))
  writeJsonl(join(localAppData, 'agent-fast', 'stats-v1', '2026-12.jsonl'), [
    { v: 1, platform: 'win32', minute: Math.floor(Date.parse('2026-12-21T06:01:00Z') / 60000), host: 'antigravity', kind: 'batch_search', us: 12000, cacheLookup: 1, cacheHit: 1, outputBytes: 420 }
  ])
  const withFast = hostsReport(range, false, { homeDir: home, appDataDir: appData, localAppDataDir: localAppData })
  assert.equal(withFast.fast.state, '有样本')
  assert.equal(withFast.fast.events, 1)
  assert.equal(withFast.fast.cacheHit, 1)
  assert.equal(withFast.fast.cacheLookup, 1)
  assert.equal(withFast.fast.outputBytes, 420)
  assert.equal(withFast.fast.replayDeltas, null)
})

test('hosts 支持 Codex JSONL 回退与 SQLite 读取及 Orca 历史状态', { skip: !HAS_SQLITE }, t => {
  const { home, appData } = makeFixture(t)
  const sqlite = process.getBuiltinModule('node:sqlite')

  // 1. Codex JSONL 回退
  writeJsonl(join(home, '.codex', 'sessions', '2026', 's1.jsonl'), [
    { timestamp: '2026-12-21T06:00:00Z', type: 'session_meta', payload: { cwd: 'D:\\Project\\alpha-codex' } },
    { timestamp: '2026-12-21T06:00:01Z', type: 'turn_context', payload: { model: 'gpt-codex' } },
    { timestamp: '2026-12-21T06:00:05Z', type: 'token_usage_record', payload: { total_tokens: 1234 } }
  ])
  const range = { timeZone: 'Asia/Taipei', start: '2026-12-20T16:00:00.000Z', endExclusive: '2026-12-21T16:00:00.000Z' }
  const fallback = hostsReport(range, true, { homeDir: home, appDataDir: appData })
  assert.equal(fallback.codex.source, 'jsonl')
  assert.equal(fallback.codex.tokensUsed, 1234)
  assert.equal(fallback.codex.byProject[0].project, 'alpha-codex')

  // 2. Codex SQLite（优先）+ Orca SQLite
  const stateDb = new sqlite.DatabaseSync(join(home, '.codex', 'state_5.sqlite'))
  stateDb.exec('CREATE TABLE threads (cwd TEXT, model TEXT, tokens_used INTEGER, updated_at_ms INTEGER)')
  const msToday = Date.parse('2026-12-21T06:10:00Z')
  stateDb.prepare('INSERT INTO threads VALUES (?, ?, ?, ?)').run('D:\\Project\\beta-codex', 'gpt-codex', 5000, msToday)
  stateDb.close()

  const histDb = new sqlite.DatabaseSync(join(home, '.codex', 'thread_history_1.sqlite'))
  histDb.exec('CREATE TABLE thread_turns (status TEXT, duration_ms INTEGER, started_at REAL, completed_at REAL)')
  histDb.prepare('INSERT INTO thread_turns VALUES (?, ?, ?, ?)').run('completed', 2500, msToday / 1000 - 2.5, msToday / 1000)
  histDb.close()

  const orcaDir = join(appData, 'orca')
  fs.mkdirSync(orcaDir, { recursive: true })
  const orcaDb = new sqlite.DatabaseSync(join(orcaDir, 'agent-session-domain.db'))
  orcaDb.exec(`
    CREATE TABLE agent_session_records (session_id TEXT, record_json TEXT);
    CREATE TABLE journal_chat_state (session_id TEXT, epoch INTEGER);
    CREATE TABLE journal_items (session_id TEXT, epoch INTEGER, item_id TEXT, turn_item_id TEXT, kind TEXT, hidden INTEGER, payload_json TEXT);
  `)
  const staleMs = Date.parse('2026-12-18T10:00:00Z')
  orcaDb.prepare('INSERT INTO agent_session_records VALUES (?, ?)').run('s1', '{}')
  orcaDb.prepare('INSERT INTO journal_chat_state VALUES (?, ?)').run('s1', 1)
  orcaDb.prepare('INSERT INTO journal_items VALUES (?, ?, ?, ?, ?, ?, ?)').run(
    's1', 1, 't1', null, 'turn', 0, JSON.stringify({ observedAt: staleMs, body: { startedAt: staleMs - 1000, completedAt: staleMs } })
  )
  orcaDb.close()

  const dbReport = hostsReport(range, false, { homeDir: home, appDataDir: appData })
  assert.equal(dbReport.codex.source, 'sqlite')
  assert.equal(dbReport.codex.tokensUsed, 5000)
  assert.equal(dbReport.codex.turns, 1)
  assert.doesNotMatch(JSON.stringify(dbReport), /beta-codex/)
  if (process.platform === 'win32') {
    assert.equal(dbReport.orca.state, '区间无样本')
    assert.equal(dbReport.orca.history.visibleItems, 1)
  }
})

test('CLI hosts 支持显式 --scan-dir、纯 JSON 输出及参数校验', t => {
  const { root, home, appData } = makeFixture(t)
  const proj = join(root, 'projects', 'demo')
  fs.mkdirSync(join(proj, '.docs-harness', 'usage'), { recursive: true })
  fs.writeFileSync(join(proj, '.docs-harness', 'config.json'), JSON.stringify({ usage_log: { enabled: true } }))
  writeJsonl(join(proj, '.docs-harness', 'usage', '2026-12.jsonl'), [
    { v: 'docs-harness/usage-event/v1', event: 'cmd.invoke', command: 'assets-check', ts: '2026-12-21T06:00:00Z', result: 'passed', duration_ms: 12, exit_code: 0, warnings: 0 }
  ])
  const env = process.platform === 'win32'
    ? { USERPROFILE: home, APPDATA: appData, TZ: 'Asia/Taipei' }
    : { HOME: home, TZ: 'Asia/Taipei' }
  const ok = spawnSync(process.execPath, [cli, 'hosts', '--from', '2026-12-21', '--to', '2026-12-21', '--scan-dir', join(root, 'projects'), '--json'], {
    env, encoding: 'utf8', timeout: 5000
  })
  assert.equal(ok.status, 0, ok.stderr)
  const data = JSON.parse(ok.stdout)
  assert.equal(data.docsHarness.discoveryMode, 'scan-dir')
  assert.equal(data.docsHarness.summary.n, 1)
  assert.doesNotMatch(ok.stdout, /demo/)

  for (const badArgs of [['overview', '--days', '1'], ['overview', '--scan-dir', root], ['hosts', '--group', 'core']]) {
    const res = spawnSync(process.execPath, [cli, ...badArgs], { env, encoding: 'utf8', timeout: 5000 })
    assert.equal(res.status, 2, badArgs.join(' '))
  }
})
