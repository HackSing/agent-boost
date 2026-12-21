import fs from 'node:fs'
import { homedir } from 'node:os'
import { basename, isAbsolute, join, resolve } from 'node:path'
import { day, percentile, report as docsReport } from './report.mjs'

const IS_WIN = process.platform === 'win32'
const WS_MARKER_RE = /Workspace:\s*([A-Za-z]:\\[^\r\n]+|\/[^\r\n]+)/
const UNMAPPED_LABEL = '(未归属项目)'
const MAX_TEXT_FILE_BYTES = 32 * 1024 * 1024

function isUnc(p) {
  return typeof p === 'string' && /^[/\\]{2}/.test(p)
}

function defaultHome() {
  return process.env.HOME || (IS_WIN ? (process.env.USERPROFILE || homedir()) : '')
}

function loadSqlite() {
  try {
    return typeof process.getBuiltinModule === 'function' ? process.getBuiltinModule('node:sqlite') : null
  } catch {
    return null
  }
}

function safeRegularFile(filePath, limitBytes = MAX_TEXT_FILE_BYTES) {
  if (!filePath || isUnc(filePath) || !isAbsolute(filePath)) return null
  const stat = fs.lstatSync(filePath, { throwIfNoEntry: false })
  if (!stat || !stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1 || stat.size > limitBytes) return null
  return stat
}

function inRange(ms, startMs, endMs) {
  if (!Number.isFinite(ms)) return false
  if (startMs !== null && ms < startMs) return false
  if (endMs !== null && ms >= endMs) return false
  return true
}

function parseIsoMs(value) {
  if (typeof value !== 'string' || !value) return NaN
  const ms = Date.parse(value)
  return Number.isFinite(ms) ? ms : NaN
}

function toEpochMs(value) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return NaN
  // Codex thread_turns stores Unix seconds on some columns and milliseconds on others.
  return value < 1e12 ? value * 1000 : value
}

function bump(map, key, delta = 1) {
  map[key] = (map[key] ?? 0) + delta
}

function sortCounts(map, limit = 0) {
  const entries = Object.entries(map).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
  return Object.fromEntries(limit > 0 ? entries.slice(0, limit) : entries)
}

function workspaceName(rawPath) {
  const trimmed = String(rawPath ?? '').trim().replace(/[\\/]+$/, '')
  if (!trimmed) return ''
  const parts = trimmed.split(/[\\/]/).filter(Boolean)
  return parts.at(-1) || basename(trimmed)
}

function walkFiles(dir, matchName, maxDepth = 4) {
  const found = []
  function walk(current, depth) {
    if (depth > maxDepth) return
    let entries
    try {
      const stat = fs.lstatSync(current, { throwIfNoEntry: false })
      if (!stat || !stat.isDirectory() || stat.isSymbolicLink()) return
      entries = fs.readdirSync(current, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      const full = join(current, entry.name)
      if (entry.isSymbolicLink()) continue
      if (entry.isDirectory()) walk(full, depth + 1)
      else if (entry.isFile() && matchName(entry.name)) found.push(full)
    }
  }
  walk(dir, 0)
  return found
}

function openReadOnlyDb(sqlite, dbPath) {
  if (!sqlite?.DatabaseSync || !safeRegularFile(dbPath, 1024 * 1024 * 1024)) return null
  const db = new sqlite.DatabaseSync(dbPath, { readOnly: true })
  try {
    db.exec('PRAGMA query_only = ON;')
  } catch {
    // readOnly flag already enforces read-only access
  }
  return db
}

export function scanAntigravity(homeDir, startMs, endMs, includeNames) {
  const brainDir = join(homeDir, '.gemini', 'antigravity', 'brain')
  const out = {
    state: '未找到',
    totalConversations: 0,
    activeConversations: 0,
    mappedConversations: 0,
    unmappedConversations: 0,
    unmappedShare: null,
    steps: 0,
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheReadShare: null,
    models: {},
    tools: {},
    fastToolPrefixes: { agentFast: 0, agyFast: 0 },
    byWorkspace: [],
    issues: {}
  }
  let brainStat
  try {
    brainStat = fs.lstatSync(brainDir, { throwIfNoEntry: false })
  } catch {
    bump(out.issues, 'read_error')
    out.state = '不可读'
    return out
  }
  if (!brainStat || !brainStat.isDirectory() || brainStat.isSymbolicLink()) return out

  const transcripts = walkFiles(brainDir, name => name === 'transcript.jsonl', 4)
  out.totalConversations = transcripts.length
  const wsBuckets = new Map()
  const wsAlias = new Map()

  function bucketFor(rawName) {
    const isUnmapped = !rawName
    const key = isUnmapped ? UNMAPPED_LABEL : rawName
    if (!wsBuckets.has(key)) {
      let label = key
      if (!isUnmapped && !includeNames) {
        if (!wsAlias.has(key)) wsAlias.set(key, 'W' + (wsAlias.size + 1))
        label = wsAlias.get(key)
      }
      wsBuckets.set(key, { workspace: label, mapped: !isUnmapped, conversations: 0, steps: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0 })
    }
    return wsBuckets.get(key)
  }

  for (const file of transcripts.sort()) {
    if (!safeRegularFile(file)) {
      bump(out.issues, 'skipped_file')
      continue
    }
    let text
    try {
      text = fs.readFileSync(file, 'utf8')
    } catch {
      bump(out.issues, 'read_error')
      continue
    }
    let wsRaw = ''
    let active = false
    let cSteps = 0
    let cIn = 0
    let cOut = 0
    let cCache = 0
    for (const line of text.split(/\r?\n/)) {
      if (!line.trim()) continue
      let obj
      try {
        obj = JSON.parse(line)
      } catch {
        bump(out.issues, 'bad_line')
        continue
      }
      if (!wsRaw && typeof obj.content === 'string') {
        const match = WS_MARKER_RE.exec(obj.content)
        if (match) wsRaw = workspaceName(match[1])
      }
      const ts = parseIsoMs(obj.created_at)
      if (!inRange(ts, startMs, endMs)) continue
      active = true
      if (obj.type !== 'PLANNER_RESPONSE') continue
      cSteps++
      out.steps++
      bump(out.models, typeof obj.model === 'string' && obj.model ? obj.model : 'unknown')
      if (Number.isFinite(obj.input_tokens) && obj.input_tokens >= 0) {
        cIn += obj.input_tokens
        out.inputTokens += obj.input_tokens
      }
      if (Number.isFinite(obj.output_tokens) && obj.output_tokens >= 0) {
        cOut += obj.output_tokens
        out.outputTokens += obj.output_tokens
      }
      if (Number.isFinite(obj.cache_read_tokens) && obj.cache_read_tokens >= 0) {
        cCache += obj.cache_read_tokens
        out.cacheReadTokens += obj.cache_read_tokens
      }
      for (const tc of Array.isArray(obj.tool_calls) ? obj.tool_calls : []) {
        if (!tc || typeof tc.name !== 'string' || !tc.name) continue
        bump(out.tools, tc.name)
        if (tc.name.startsWith('mcp_agent-fast_fast_')) out.fastToolPrefixes.agentFast++
        else if (tc.name.startsWith('mcp_agy-fast_fast_')) out.fastToolPrefixes.agyFast++
      }
    }
    if (!active) continue
    out.activeConversations++
    if (wsRaw) out.mappedConversations++
    else out.unmappedConversations++
    const bucket = bucketFor(wsRaw)
    bucket.conversations++
    bucket.steps += cSteps
    bucket.inputTokens += cIn
    bucket.outputTokens += cOut
    bucket.cacheReadTokens += cCache
  }

  out.tools = sortCounts(out.tools, 20)
  out.models = sortCounts(out.models)
  if (out.activeConversations) {
    out.unmappedShare = out.unmappedConversations / out.activeConversations
  }
  const denom = out.inputTokens + out.cacheReadTokens
  if (denom > 0) out.cacheReadShare = out.cacheReadTokens / denom
  out.byWorkspace = [...wsBuckets.values()].sort((a, b) => (b.inputTokens + b.outputTokens) - (a.inputTokens + a.outputTokens))
  out.state = out.activeConversations ? '有样本' : out.totalConversations ? '区间无样本' : '未找到'
  return out
}

function scanCodexJsonl(sessionsDir, startMs, endMs, includeNames) {
  const out = {
    source: 'jsonl',
    state: '未找到',
    history: { threads: 0, turns: 0, latestUpdatedAt: null },
    threads: 0,
    turns: 0,
    tokensUsed: 0,
    status: {},
    turnLatencyMs: percentile([]),
    models: {},
    byProject: [],
    issues: {}
  }
  const files = walkFiles(sessionsDir, name => name.endsWith('.jsonl'), 5)
  out.history.threads = files.length
  const projBuckets = new Map()
  const alias = new Map()
  for (const file of files.sort()) {
    if (!safeRegularFile(file)) {
      bump(out.issues, 'skipped_file')
      continue
    }
    let text
    try {
      text = fs.readFileSync(file, 'utf8')
    } catch {
      bump(out.issues, 'read_error')
      continue
    }
    let cwdName = ''
    let active = false
    let tok = 0
    let latestMs = NaN
    let model = ''
    for (const line of text.split(/\r?\n/)) {
      if (!line.trim()) continue
      let obj
      try {
        obj = JSON.parse(line)
      } catch {
        bump(out.issues, 'bad_line')
        continue
      }
      const ts = parseIsoMs(obj.timestamp ?? obj.ts ?? obj.created_at)
      if (Number.isFinite(ts) && (!Number.isFinite(latestMs) || ts > latestMs)) latestMs = ts
      const p = obj.payload
      if (obj.type === 'session_meta' && p && typeof p.cwd === 'string' && !cwdName) cwdName = workspaceName(p.cwd)
      if (obj.type === 'turn_context' && p && typeof p.model === 'string' && !model) model = p.model
      if (inRange(ts, startMs, endMs)) {
        active = true
        if (obj.type === 'token_usage_record' && p && Number.isFinite(p.total_tokens)) tok += p.total_tokens
      }
    }
    if (Number.isFinite(latestMs)) {
      const iso = new Date(latestMs).toISOString()
      if (!out.history.latestUpdatedAt || iso > out.history.latestUpdatedAt) out.history.latestUpdatedAt = iso
    }
    if (!active) continue
    out.threads++
    out.tokensUsed += tok
    if (model) bump(out.models, model)
    const rawKey = cwdName || '(未知)'
    if (!projBuckets.has(rawKey)) {
      let label = rawKey
      if (cwdName && !includeNames) {
        if (!alias.has(rawKey)) alias.set(rawKey, 'C' + (alias.size + 1))
        label = alias.get(rawKey)
      }
      projBuckets.set(rawKey, { project: label, threads: 0, tokensUsed: 0 })
    }
    const b = projBuckets.get(rawKey)
    b.threads++
    b.tokensUsed += tok
  }
  out.models = sortCounts(out.models)
  out.byProject = [...projBuckets.values()].sort((a, b) => b.tokensUsed - a.tokensUsed)
  out.state = out.threads ? '有样本' : out.history.threads ? '区间无样本' : '未找到'
  return out
}

export function scanCodex(homeDir, startMs, endMs, includeNames) {
  const codexDir = join(homeDir, '.codex')
  const statePath = join(codexDir, 'state_5.sqlite')
  const histPath = join(codexDir, 'thread_history_1.sqlite')
  const sessionsDir = join(codexDir, 'sessions')
  const sqlite = loadSqlite()
  if (!sqlite || !safeRegularFile(statePath, 1024 * 1024 * 1024)) {
    return scanCodexJsonl(sessionsDir, startMs, endMs, includeNames)
  }

  const out = {
    source: 'sqlite',
    state: '未找到',
    history: { threads: 0, turns: 0, latestUpdatedAt: null },
    threads: 0,
    turns: 0,
    tokensUsed: 0,
    status: {},
    turnLatencyMs: percentile([]),
    models: {},
    byProject: [],
    issues: {}
  }

  const projBuckets = new Map()
  const alias = new Map()
  const db = (() => {
    try {
      return openReadOnlyDb(sqlite, statePath)
    } catch {
      bump(out.issues, 'state_db_unreadable')
      return null
    }
  })()
  if (!db) return scanCodexJsonl(sessionsDir, startMs, endMs, includeNames)

  try {
    const rows = db.prepare('SELECT cwd, model, tokens_used, updated_at_ms FROM threads ORDER BY updated_at_ms DESC').all()
    out.history.threads = rows.length
    for (const row of rows) {
      const updatedMs = Number(row.updated_at_ms)
      if (Number.isFinite(updatedMs)) {
        const iso = new Date(updatedMs).toISOString()
        if (!out.history.latestUpdatedAt || iso > out.history.latestUpdatedAt) out.history.latestUpdatedAt = iso
      }
      if (!inRange(updatedMs, startMs, endMs)) continue
      out.threads++
      const tok = Number.isFinite(Number(row.tokens_used)) ? Number(row.tokens_used) : 0
      out.tokensUsed += tok
      bump(out.models, typeof row.model === 'string' && row.model ? row.model : 'unknown')
      const rawName = workspaceName(row.cwd)
      const rawKey = rawName || '(未知)'
      if (!projBuckets.has(rawKey)) {
        let label = rawKey
        if (rawName && !includeNames) {
          if (!alias.has(rawKey)) alias.set(rawKey, 'C' + (alias.size + 1))
          label = alias.get(rawKey)
        }
        projBuckets.set(rawKey, { project: label, threads: 0, tokensUsed: 0 })
      }
      const b = projBuckets.get(rawKey)
      b.threads++
      b.tokensUsed += tok
    }
  } catch {
    bump(out.issues, 'state_query_failed')
  } finally {
    db.close()
  }

  const hdb = (() => {
    try {
      return openReadOnlyDb(sqlite, histPath)
    } catch {
      bump(out.issues, 'history_db_unreadable')
      return null
    }
  })()
  if (hdb) {
    try {
      const rows = hdb.prepare('SELECT status, duration_ms, started_at, completed_at FROM thread_turns').all()
      out.history.turns = rows.length
      const durations = []
      for (const row of rows) {
        const ts = toEpochMs(Number(row.completed_at ?? row.started_at))
        if (!inRange(ts, startMs, endMs)) continue
        out.turns++
        bump(out.status, typeof row.status === 'string' && row.status ? row.status : 'unknown')
        const dur = Number(row.duration_ms)
        if (Number.isFinite(dur) && dur >= 0) durations.push(dur)
      }
      out.turnLatencyMs = percentile(durations)
    } catch {
      bump(out.issues, 'history_query_failed')
    } finally {
      hdb.close()
    }
  }

  out.models = sortCounts(out.models)
  out.byProject = [...projBuckets.values()].sort((a, b) => b.tokensUsed - a.tokensUsed)
  out.state = out.threads || out.turns ? '有样本' : out.history.threads ? '区间无样本' : '未找到'
  return out
}

function orcaDbPath(homeDir, appDataDir, xdgConfigDir) {
  if (process.platform === 'darwin') return join(homeDir, 'Library', 'Application Support', 'orca', 'agent-session-domain.db')
  if (IS_WIN) return appDataDir ? join(appDataDir, 'orca', 'agent-session-domain.db') : ''
  return join(xdgConfigDir || join(homeDir, '.config'), 'orca', 'agent-session-domain.db')
}

export function scanOrca(homeDir, startMs, endMs, options = {}) {
  const dbPath = orcaDbPath(homeDir, options.appDataDir ?? process.env.APPDATA ?? '', options.xdgConfigDir ?? process.env.XDG_CONFIG_HOME ?? '')
  const out = {
    state: '未找到',
    history: { visibleItems: 0, latestObservedAt: null },
    sessions: 0,
    turns: 0,
    tools: 0,
    linkedTurns: 0,
    checks: 0,
    pageArgs: 0,
    avgTurnMs: null,
    report: 0,
    estimate: 0,
    latestReportedContext: null,
    issues: {}
  }
  if (!dbPath || !safeRegularFile(dbPath, 4 * 1024 * 1024 * 1024)) return out
  const sqlite = loadSqlite()
  if (!sqlite) {
    out.state = '不支持'
    return out
  }
  let db
  try {
    db = openReadOnlyDb(sqlite, dbPath)
  } catch {
    out.state = '不可读'
    bump(out.issues, 'db_unreadable')
    return out
  }
  if (!db) return out
  try {
    const meta = db.prepare(`SELECT COUNT(*) AS n, MAX(json_extract(payload_json, '$.observedAt')) AS latest FROM journal_items WHERE hidden = 0`).get()
    out.history.visibleItems = Number(meta?.n ?? 0)
    if (meta?.latest != null && Number.isFinite(Number(meta.latest))) {
      out.history.latestObservedAt = new Date(Number(meta.latest)).toISOString()
    }
    const lower = startMs ?? -1
    const upper = endMs ?? 9e15
    const rows = db.prepare(`
      SELECT j.session_id, j.epoch, j.kind,
        json_extract(j.payload_json, '$.body.startedAt') AS started_at,
        json_extract(j.payload_json, '$.body.completedAt') AS completed_at,
        json_extract(j.payload_json, '$.body.contextUsage.used.kind') AS usage_kind,
        json_extract(j.payload_json, '$.body.contextUsage.used.usedTokens') AS used_tokens,
        json_extract(j.payload_json, '$.body.name') IN ('agent-fast/run_checks','mcp_agent-fast_fast_run_checks','mcp__agent_fast__run_checks','run_checks','mcp_agy-fast_fast_run_checks') AS is_check,
        json_type(j.payload_json, '$.body.input.replay') = 'text' AS has_page,
        json_extract(j.payload_json, '$.observedAt') AS observed_at,
        t.item_id IS NOT NULL AS linked
      FROM journal_items j
      JOIN agent_session_records r USING(session_id)
      JOIN journal_chat_state cs ON cs.session_id = j.session_id AND cs.epoch = j.epoch
      LEFT JOIN journal_items t ON t.session_id = j.session_id AND t.epoch = j.epoch AND t.item_id = j.turn_item_id AND t.kind = 'turn' AND t.hidden = 0
      WHERE j.hidden = 0 AND j.kind IN ('turn', 'tool-call')
        AND json_extract(j.payload_json, '$.observedAt') >= ?
        AND json_extract(j.payload_json, '$.observedAt') < ?
    `).all(lower, upper)
    const sessions = new Set()
    let totalTurnMs = 0
    let timedTurns = 0
    let latestRepTs = -1
    for (const row of rows) {
      const obs = Number(row.observed_at)
      if (!inRange(obs, startMs, endMs)) continue
      sessions.add(row.session_id + '\0' + row.epoch)
      if (row.kind === 'turn') {
        out.turns++
        const a = Number(row.started_at)
        const b = Number(row.completed_at)
        if (Number.isFinite(a) && Number.isFinite(b) && b >= a) {
          totalTurnMs += b - a
          timedTurns++
        }
        if (row.usage_kind === 'report') {
          out.report++
          if (Number.isFinite(Number(row.used_tokens)) && obs >= latestRepTs) {
            latestRepTs = obs
            out.latestReportedContext = Number(row.used_tokens)
          }
        } else if (row.usage_kind === 'estimate') {
          out.estimate++
        }
      } else {
        out.tools++
        if (row.linked) out.linkedTurns++
        if (row.is_check) {
          out.checks++
          if (row.has_page) out.pageArgs++
        }
      }
    }
    out.sessions = sessions.size
    if (timedTurns > 0) out.avgTurnMs = Math.round(totalTurnMs / timedTurns)
    out.state = out.sessions ? '有样本' : out.history.visibleItems ? '区间无样本' : '未找到'
  } catch {
    out.state = '不可读'
    bump(out.issues, 'query_failed')
  } finally {
    db.close()
  }
  return out
}

function scanHookFile(filePath, startMs, endMs) {
  const out = {
    state: '未找到',
    n: 0,
    decisions: {},
    reasonCodes: {},
    errorTypes: {},
    latencyMs: percentile([]),
    issues: {}
  }
  if (!safeRegularFile(filePath)) return out
  let text
  try {
    text = fs.readFileSync(filePath, 'utf8')
  } catch {
    out.state = '不可读'
    bump(out.issues, 'read_error')
    return out
  }
  let totalRows = 0
  const durations = []
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim()) continue
    let obj
    try {
      obj = JSON.parse(line)
    } catch {
      bump(out.issues, 'bad_line')
      continue
    }
    totalRows++
    const ts = parseIsoMs(obj.ts)
    if (!inRange(ts, startMs, endMs)) continue
    out.n++
    bump(out.decisions, typeof obj.decision === 'string' && obj.decision ? obj.decision : 'unknown')
    bump(out.reasonCodes, typeof obj.reason_code === 'string' && obj.reason_code ? obj.reason_code : 'unknown')
    if (typeof obj.error_type === 'string' && obj.error_type) bump(out.errorTypes, obj.error_type)
    if (Number.isFinite(obj.duration_ms) && obj.duration_ms >= 0) durations.push(obj.duration_ms)
  }
  out.decisions = sortCounts(out.decisions)
  out.reasonCodes = sortCounts(out.reasonCodes)
  out.errorTypes = sortCounts(out.errorTypes)
  out.latencyMs = percentile(durations)
  out.state = out.n ? '有样本' : totalRows ? '区间无样本' : '未找到'
  return out
}

export function scanHooks(homeDir, startMs, endMs) {
  const dir = join(homeDir, '.docs-harness', 'logs')
  return {
    preToolUse: scanHookFile(join(dir, 'pre-tool-hook.jsonl'), startMs, endMs),
    stop: scanHookFile(join(dir, 'stop-hook.jsonl'), startMs, endMs)
  }
}

export function scanFastWindows(homeDir, startMs, endMs, options = {}) {
  const localAppData = options.localAppDataDir ?? process.env.LOCALAPPDATA ?? join(homeDir, 'AppData', 'Local')
  const baseDir = resolve(localAppData, 'agent-fast')
  const out = {
    state: IS_WIN || options.localAppDataDir ? '未启用' : '仅 Windows 汇总',
    enabled: false,
    events: 0,
    shards: 0,
    invalidLines: 0,
    byHost: {},
    byKind: {},
    cacheLookup: 0,
    cacheHit: 0,
    outputBytes: 0,
    failed: 0,
    error: 0,
    latencyMs: percentile([]),
    replayDeltas: null
  }
  if (!IS_WIN && !options.localAppDataDir) return out
  if (isUnc(baseDir)) return out
  const cfgPath = join(baseDir, 'stats-config.json')
  if (safeRegularFile(cfgPath, 16384)) {
    try {
      const cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8'))
      out.enabled = Boolean(cfg && cfg.version === 1 && cfg.enabled === true)
    } catch {
      out.enabled = false
    }
  }
  const statsDir = join(baseDir, 'stats-v1')
  const dirStat = fs.lstatSync(statsDir, { throwIfNoEntry: false })
  if (!dirStat || !dirStat.isDirectory() || dirStat.isSymbolicLink()) return out
  const durations = []
  for (const file of fs.readdirSync(statsDir).sort()) {
    if (!/^\d{4}-(0[1-9]|1[012])\.jsonl$/.test(file)) continue
    const full = join(statsDir, file)
    if (!safeRegularFile(full, 9 * 1024 * 1024)) continue
    out.shards++
    const text = fs.readFileSync(full, 'utf8')
    for (const line of text.split(/\r?\n/)) {
      if (!line.trim()) continue
      let row
      try {
        row = JSON.parse(line)
      } catch {
        out.invalidLines++
        continue
      }
      if (!row || row.v !== 1 || row.platform !== 'win32' || typeof row.minute !== 'number' || typeof row.host !== 'string' || typeof row.kind !== 'string') {
        out.invalidLines++
        continue
      }
      const tsMs = row.minute * 60000
      if (!inRange(tsMs, startMs, endMs === null ? null : endMs + 60000)) continue
      out.events++
      bump(out.byHost, row.host)
      bump(out.byKind, row.kind)
      if (Number.isFinite(row.cacheLookup) && row.cacheLookup >= 0) out.cacheLookup += row.cacheLookup
      if (Number.isFinite(row.cacheHit) && row.cacheHit >= 0) out.cacheHit += row.cacheHit
      if (Number.isFinite(row.outputBytes) && row.outputBytes >= 0) out.outputBytes += row.outputBytes
      if (Number.isFinite(row.failed) && row.failed >= 0) out.failed += row.failed
      if (Number.isFinite(row.error) && row.error >= 0) out.error += row.error
      if (Number.isFinite(row.us) && row.us >= 0) durations.push(row.us / 1000)
    }
  }
  out.byHost = sortCounts(out.byHost)
  out.byKind = sortCounts(out.byKind)
  out.latencyMs = percentile(durations)
  out.state = out.events ? '有样本' : out.enabled ? '区间无样本' : out.shards ? '已暂停（含历史）' : '未启用'
  return out
}

function collectScanDirProjects(scanDir) {
  const normalized = resolve(scanDir)
  if (isUnc(normalized) || !isAbsolute(normalized)) throw new Error('无效 --scan-dir')
  const stat = fs.lstatSync(normalized, { throwIfNoEntry: false })
  if (!stat || !stat.isDirectory() || stat.isSymbolicLink()) throw new Error('无效 --scan-dir')
  const projects = []
  const candidates = []
  for (const entry of fs.readdirSync(normalized, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    if (!entry.isDirectory() || entry.isSymbolicLink()) continue
    candidates.push({ name: entry.name, path: join(normalized, entry.name) })
  }
  const subHarness = join(normalized, 'agent-boost', 'packages', 'docs-harness')
  const subStat = fs.lstatSync(subHarness, { throwIfNoEntry: false })
  if (subStat?.isDirectory() && !subStat.isSymbolicLink()) {
    candidates.push({ name: 'agent-boost/docs-harness', path: subHarness })
  }
  for (const cand of candidates) {
    const usageDir = join(cand.path, '.docs-harness', 'usage')
    const uStat = fs.lstatSync(usageDir, { throwIfNoEntry: false })
    if (uStat?.isDirectory() && !uStat.isSymbolicLink()) {
      projects.push({ ...cand, id: 'P' + (projects.length + 1) })
    }
  }
  return projects
}

export function hostsReport(range, includeNames, options = {}) {
  const rawHome = options.homeDir ?? defaultHome()
  if (!rawHome || isUnc(rawHome) || !isAbsolute(rawHome)) throw new Error('无法定位用户主目录')
  const homeDir = resolve(rawHome)
  const startMs = range.start ? Date.parse(range.start) : null
  const endMs = range.endExclusive ? Date.parse(range.endExclusive) : null

  const antigravity = scanAntigravity(homeDir, startMs, endMs, includeNames)
  const codex = scanCodex(homeDir, startMs, endMs, includeNames)
  const orca = scanOrca(homeDir, startMs, endMs, options)
  const hooks = scanHooks(homeDir, startMs, endMs)
  const fast = scanFastWindows(homeDir, startMs, endMs, options)

  let docsHarness
  if (options.registryError) {
    docsHarness = { state: '清单不可读', discoveryMode: 'registry', covered: 0, projects: [], summary: null }
  } else {
    const discoveryMode = options.scanDir ? 'scan-dir' : (options.registeredProjects?.length ? 'registry' : 'empty')
    const selected = options.scanDir
      ? collectScanDirProjects(options.scanDir)
      : (options.registeredProjects ?? [])
    if (!selected.length) {
      docsHarness = { state: '未登记', discoveryMode, covered: 0, projects: [], summary: null }
    } else {
      const rep = docsReport(selected, range, includeNames)
      docsHarness = {
        state: rep.summary.n ? '有样本' : '区间无样本',
        discoveryMode,
        covered: rep.covered,
        projectsCount: rep.projects.length,
        projects: rep.projects,
        summary: rep.summary
      }
    }
  }

  return {
    source: 'Agent Boost 只读跨宿主汇总',
    platform: process.platform,
    generatedOn: day(new Date()),
    range,
    antigravity,
    codex,
    orca,
    fast,
    docsHarness,
    hooks,
    limitations: [
      '各数据源无确定跨层主键，严禁把 Antigravity / Codex / Orca / Fast / Docs Harness 计数直接相加。',
      'Antigravity 缺少明确 Workspace 标记的会话统一归入 (未归属项目) 并单列占比，不做猜测。',
      'Windows 下 Fast 内部计数默认关闭（agent-fast stats enable 开启），且不启用日常上下文注入/回取，不伪造空字节差。',
      '不自动发现磁盘项目；Docs Harness 仅汇总已登记项目，除非显式传入 --scan-dir。'
    ]
  }
}
