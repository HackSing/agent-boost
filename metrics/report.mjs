import { scan } from './read.mjs'

const commands = new Set(('plan acceptance runtime knowledge adr project release structure usage view self-test assets-check plugin report checklist').split(' '))
const actions = new Set(('select create show list amend settle check record init inspect update query upgrade diff uninstall sync report closeout').split(' '))
const results = new Set(('active amended blocked created deprecated dry_run_invalid dry_run_valid error failed frozen implemented listed needs_delivery needs_host_selection ok passed pending shown skipped synced updated upgraded user_pending warning written superseded settled selected applied planned installed already_consistent').split(' '))

export function day(date) {
  return [date.getFullYear().toString().padStart(4, '0'), String(date.getMonth()+1).padStart(2, '0'),
    String(date.getDate()).padStart(2, '0')].join('-')
}

function validDate(value) {
  const date = new Date(value + 'T00:00:00Z')
  return Number.isFinite(+date) && date.toISOString().startsWith(value + 'T')
}

function timestamp(ts) {
  if (typeof ts !== 'string' ||
      !/^\d{4}-\d\d-\d\dT(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d+)?(?:Z|[+-]\d\d:\d\d)$/.test(ts) ||
      !validDate(ts.slice(0, 10))) return NaN
  return Date.parse(ts)
}

function mode(flags) {
  const fast = flags?.fast
  const strict = flags?.strict
  if (fast === true && strict === true) return 'fast+strict'
  if (fast === true && (strict === undefined || strict === false)) return 'fast'
  if (strict === true && (fast === undefined || fast === false)) return 'strict'
  return fast === false && strict === false ? '普通' : '未知'
}

export function percentile(values) {
  const n = values.length
  if (!n) return { n, median: null, p95: null }
  values.sort((a,b) => a-b)
  return { n, small: n < 20, median: (values[Math.floor((n-1)/2)] + values[Math.floor(n/2)]) / 2,
    p95: values[Math.ceil(.95*n)-1] }
}

function bucket() {
  return {
    n: 0, first: null, last: null, exits: {}, results: {},
    latencyMs: { all: [], zero: [], nonzero: [], unknown: [] },
    assets: { n: 0, passed: 0, decided: 0, rate: null, latest: null },
    warningsKnown: 0, withWarnings: 0, hitsKnown: 0, withHits: 0
  }
}

function count(obj, key) {
  obj[key] = (obj[key] ?? 0) + 1
}

function measured(n) {
  return Number.isSafeInteger(n) && n >= 0
}

function record(b, row, ts) {
  b.n++
  if (!b.first || ts < b.first) b.first = ts
  if (!b.last || ts > b.last) b.last = ts
  const result = results.has(row.result) ? row.result : 'unknown'
  const exit = measured(row.exit_code) && row.exit_code <= 255 ? row.exit_code : 'unknown'
  count(b.results, result)
  count(b.exits, exit)
  if (measured(row.duration_ms)) {
    b.latencyMs.all.push(row.duration_ms)
    b.latencyMs[exit === 'unknown' ? 'unknown' : exit ? 'nonzero' : 'zero'].push(row.duration_ms)
  }
  if (measured(row.warnings)) {
    b.warningsKnown++
    if (row.warnings) b.withWarnings++
  }
  if (measured(row.hits)) {
    b.hitsKnown++
    if (row.hits) b.withHits++
  }
  if (row.command === 'assets-check') {
    const a = b.assets
    a.n++
    if (result === 'passed') a.passed++
    if (result === 'passed' || result === 'failed') a.decided++
    if (!a.latest || ts >= a.latest.ts) a.latest = {
      ts, result, warnings: measured(row.warnings) ? row.warnings : null,
      failures: measured(row.failures) ? row.failures : null
    }
  }
}

function finish(b) {
  for (const key of Object.keys(b.latencyMs)) b.latencyMs[key] = percentile(b.latencyMs[key])
  if (b.assets.decided) b.assets.rate = b.assets.passed / b.assets.decided
  return b
}

function series() {
  const total = bucket()
  const daily = new Map()
  const groups = new Map()
  function add(row, ts, date) {
    const command = commands.has(row.command) ? row.command : 'unknown'
    const action = row.action === undefined ? '' : actions.has(row.action) ? row.action : 'unknown'
    const label = action ? command + ' ' + action : command
    const m = mode(row.flags)
    const key = label + '/' + m
    if (!groups.has(key)) groups.set(key, { command: label, mode: m, summary: bucket(), days: new Map() })
    const group = groups.get(key)
    record(total, row, ts)
    record(group.summary, row, ts)
    for (const map of [daily, group.days]) {
      if (!map.has(date)) map.set(date, bucket())
      record(map.get(date), row, ts)
    }
  }
  function trend(map) {
    return [...map.keys()].sort().map(date => ({ date, ...finish(map.get(date)) }))
  }
  function summary() {
    return { ...finish(total), activeDays: daily.size, daily: trend(daily),
      commands: [...groups.values()].map(g => ({
        command: g.command, mode: g.mode, ...finish(g.summary), daily: trend(g.days)
      })).sort((a,b) => b.n-a.n) }
  }
  return { add, summary }
}

export function report(selected, range, names) {
  const combined = series()
  const seen = new Set()
  const projects = selected.map(({ name, path, id }) => {
    const data = series()
    const history = { n: 0, first: null, last: null }
    const source = scan(path, seen, row => {
      const time = timestamp(row.ts)
      if (!Number.isFinite(time) || typeof row.command !== 'string' || !row.command.trim()) return false
      const instant = new Date(time)
      const ts = instant.toISOString()
      history.n++
      if (!history.first || ts < history.first) history.first = ts
      if (!history.last || ts > history.last) history.last = ts
      if ((!range.start || ts >= range.start) && (!range.endExclusive || ts < range.endExclusive)) {
        const date = day(instant)
        data.add(row, ts, date)
        combined.add(row, ts, date)
      }
      return true
    })
    const summary = data.summary()
    const state = source.unavailable ?? (summary.n ? '有样本' : history.n ? '区间无样本' :
      Object.keys(source.issues).length ? '无有效样本' : '未记录')
    return { id, ...(names && { name }), state, source, history, summary }
  })
  return { source: 'Docs Harness usage v1 · cmd.invoke', range, projects,
    covered: projects.filter(p => p.summary.n).length, summary: combined.summary() }
}
