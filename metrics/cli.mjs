import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { location, registry } from '../downstream/registry.mjs'
import { day, report } from './report.mjs'

const help = `合仓只读统计 · node metrics/cli.mjs 或 npm run --silent metrics -- 后接
  overview [--group GROUP]
  project NAME [--group GROUP]
时间任选一项：--days 7 或 --days 30（默认，含今天的本地自然日）
              --from YYYY-MM-DD --to YYYY-MM-DD（含首尾）或 --all
--json 默认只显示项目代号，加 --include-names 可带名称。--help 查看帮助。
仅统计登记项目 Docs Harness 用量，不衡量 Fast 提速或任务完成率。`

function midnight(s) {
  const date = new Date(s + 'T00:00:00')
  if (!/^\d{4}-\d\d-\d\d$/.test(s) || day(date) !== s) throw new Error()
  return date
}

function options(args) {
  const string = { type: 'string' }
  const flag = { type: 'boolean' }
  const { values: v, positionals: p, tokens } = parseArgs({
    args, tokens: true, allowPositionals: true,
    options: { group: string, days: string, from: string, to: string, all: flag,
      json: flag, 'include-names': flag }
  })
  if (tokens.filter(t => t.kind === 'option').length !== Object.keys(v).length ||
      !(p[0] === 'overview' && p.length === 1 || p[0] === 'project' && p.length === 2 && p[1].trim()) ||
      v.group !== undefined && (!v.group.trim() || v.group !== v.group.trim()) ||
      v.days !== undefined && !['7','30'].includes(v.days) ||
      [v.days, v.all, v.from ?? v.to].filter(x => x !== undefined).length > 1) throw new Error()
  const range = { timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone, start: null, endExclusive: null }
  if (!v.all) {
    const custom = v.from !== undefined || v.to !== undefined
    const end = midnight(custom ? v.to : day(new Date()))
    const start = custom ? midnight(v.from) : new Date(end)
    if (!custom) start.setDate(start.getDate() - Number(v.days ?? 30) + 1)
    if (start > end) throw new Error()
    end.setDate(end.getDate()+1)
    range.start = start.toISOString()
    range.endExclusive = end.toISOString()
  }
  return { ...v, range, name: p[1] }
}

const dist = obj => Object.entries(obj).map(([k,v]) => k + '×' + v).join(' ') || '—'
const latency = x => x.n ? `${x.median}/${x.p95} (n=${x.n}${x.small ? '*' : ''})` : '—'

function line(b) {
  const a = b.assets
  const pass = a.decided ? `${a.passed}/${a.decided} (${(a.rate*100).toFixed(1)}%)` : '—'
  return `${b.n} 次 · 退出 ${dist(b.exits)} · 结果 ${dist(b.results)} · ${latency(b.latencyMs.all)}` +
    (a.n ? ` · 资产通过 ${pass} 未判 ${a.n-a.decided}` : '') +
    (b.warningsKnown ? ` · 有告警 ${b.withWarnings}/${b.warningsKnown}` : '') +
    (b.hitsKnown ? ` · 有命中 ${b.withHits}/${b.hitsKnown}` : '')
}

function details(b, dailyCommands) {
  const latest = b.assets.latest
  if (latest) console.log(`末次资产检查 ${latest.ts} · ${latest.result} · 失败 ${latest.failures ?? '—'} · 告警 ${latest.warnings ?? '—'}`)
  const slow = b.commands.filter(c => c.latencyMs.all.n >= 20)
    .sort((a,b) => b.latencyMs.all.p95 - a.latencyMs.all.p95)[0]
  if (slow) console.log(`P95 最高（至少20条耗时） ${slow.command} [${slow.mode}] ${slow.latencyMs.all.p95} ms，n=${slow.latencyMs.all.n}`)
  const missing = b.n - b.latencyMs.all.n
  console.log(`待核对 · 明确失败 ${b.results.failed ?? 0} · 错误 ${b.results.error ?? 0} · 结果未知 ${b.results.unknown ?? 0} · 耗时缺失 ${missing}`)
  console.log('命令与模式（按次数）')
  for (const c of b.commands) {
    const l = c.latencyMs
    console.log(`  ${c.command} [${c.mode}] ${line(c)} · 退零 ${latency(l.zero)} 非零 ${latency(l.nonzero)} 未知 ${latency(l.unknown)}`)
    if (dailyCommands) for (const d of c.daily) console.log('    ', d.date, line(d))
  }
  console.log('每日趋势')
  for (const d of b.daily) console.log(' ', d.date, line(d))
}

function display(r, single) {
  const { start, endExclusive, timeZone } = r.range
  console.log(r.source, timeZone, start ? `[${start}, ${endExclusive})` : '全量')
  console.log(`有样本项目 ${r.covered}/${r.projects.length} · 时间戳 UTC · 中位/P95 毫秒 · * 少于20条 · — 暂无数据`)
  if (!r.projects.length) return console.log('未登记项目')
  for (const { id, name, state, source, history, summary: b } of r.projects) {
    console.log(`\n${id} ${name} · ${state} · 记录${source.logging} · 已读 ${source.shards} 分片 · 异常 ${dist(source.issues)}`)
    if (history.n) console.log('历史', history.n, history.first, '至', history.last)
    if (b.n) console.log('区间', b.first, '至', b.last, b.activeDays, '活跃天 ·', line(b))
  }
  if (r.summary.n) {
    console.log('\n合计', r.summary.activeDays, '活跃天 ·', line(r.summary))
    details(r.summary, single)
  }
  console.log('仅含可读记录，缺日不补零。非零退出可能表示待交付。无任务关联与版本对照，无法推算任务完成率或 Fast 提速。')
}

export function main(args) {
  if (!args.length || args.length === 1 && args[0] === '--help') return console.log(help)
  let error = '参数无效，请查看 metrics --help'
  try {
    const v = options(args)
    error = '无法读取个人清单，请检查 HOME、权限及格式'
    const selected = registry(location(), { action: 'list' })
      .map((p,i) => ({ ...p, id: 'P' + (i+1) }))
      .filter(p => (!v.group || p.group === v.group) && (!v.name || p.name === v.name))
    error = '未找到匹配的登记项目'
    if (!selected.length && (v.name || v.group)) throw new Error()
    error = '无法生成报表'
    const data = report(selected, v.range, !v.json || v['include-names'])
    if (v.json) console.log(JSON.stringify(data))
    else display(data, Boolean(v.name))
  } catch {
    console.error(error)
    process.exitCode = 2
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2))
}
