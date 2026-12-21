import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { location, registry } from '../downstream/registry.mjs'
import { day, report } from './report.mjs'
import { hostsReport } from './hosts.mjs'

const help = `合仓只读统计 · node metrics/cli.mjs 或 npm run --silent metrics -- 后接
  overview [--group GROUP]
  project NAME [--group GROUP]
  hosts [--scan-dir ABS]
时间任选一项：--days 7 或 --days 30（默认，含今天的本地自然日；hosts 另支持 --days 1）
              --from YYYY-MM-DD --to YYYY-MM-DD（含首尾）或 --all
--json 默认对项目名匿名化，加 --include-names 可带名称。--help 查看帮助。
overview/project 仅统计登记项目 Docs Harness 用量；hosts 分层只读汇总 Antigravity、Codex、Orca、Docs Harness 与钩子日志。`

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
      'scan-dir': string, json: flag, 'include-names': flag }
  })
  const modeCmd = p[0]
  const validCmd = modeCmd === 'overview' && p.length === 1 ||
    modeCmd === 'hosts' && p.length === 1 ||
    modeCmd === 'project' && p.length === 2 && p[1].trim()
  const allowedDays = modeCmd === 'hosts' ? ['1', '7', '30'] : ['7', '30']
  if (tokens.filter(t => t.kind === 'option').length !== Object.keys(v).length ||
      !validCmd ||
      (modeCmd !== 'hosts' && v['scan-dir'] !== undefined) ||
      (modeCmd === 'hosts' && v.group !== undefined) ||
      v.group !== undefined && (!v.group.trim() || v.group !== v.group.trim()) ||
      v['scan-dir'] !== undefined && (!v['scan-dir'].trim() || v['scan-dir'] !== v['scan-dir'].trim()) ||
      v.days !== undefined && !allowedDays.includes(v.days) ||
      [v.days, v.all, v.from ?? v.to].filter(x => x !== undefined).length > 1) throw new Error()
  const range = { timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone, start: null, endExclusive: null }
  if (!v.all) {
    const custom = v.from !== undefined || v.to !== undefined
    const end = midnight(custom ? v.to : day(new Date()))
    const start = custom ? midnight(v.from) : new Date(end)
    if (!custom) start.setDate(start.getDate() - Number(v.days ?? (modeCmd === 'hosts' ? 1 : 30)) + 1)
    if (start > end) throw new Error()
    end.setDate(end.getDate()+1)
    range.start = start.toISOString()
    range.endExclusive = end.toISOString()
  }
  return { ...v, modeCmd, range, name: p[1] }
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

function displayHosts(r) {
  const { start, endExclusive, timeZone } = r.range
  console.log(`${r.source} · ${r.platform} · ${timeZone} · ${start ? `[${start}, ${endExclusive})` : '全量'}`)
  const a = r.antigravity
  console.log(`\n[Antigravity] ${a.state} · 历史 ${a.totalConversations} 会话`)
  if (a.activeConversations) {
    const share = a.cacheReadShare !== null ? `${(a.cacheReadShare * 100).toFixed(1)}%` : '—'
    const unmappedPct = a.unmappedShare !== null ? `${(a.unmappedShare * 100).toFixed(1)}%` : '—'
    console.log(`  活跃 ${a.activeConversations}（归属 ${a.mappedConversations} / 未归属 ${a.unmappedConversations} = ${unmappedPct}） · 步数 ${a.steps}`)
    console.log(`  Token 输入 ${a.inputTokens} / 输出 ${a.outputTokens} / 缓存读取 ${a.cacheReadTokens}（占比 ${share}）`)
    console.log(`  模型 ${dist(a.models)} · Fast 工具前缀 agent-fast=${a.fastToolPrefixes.agentFast} agy-fast=${a.fastToolPrefixes.agyFast}`)
    for (const w of a.byWorkspace) console.log(`  - ${w.workspace}: ${w.conversations} 会话 · ${w.steps} 步 · 输入 ${w.inputTokens} / 输出 ${w.outputTokens} / 缓存 ${w.cacheReadTokens}`)
  }
  const c = r.codex
  console.log(`\n[Codex] ${c.state} · 来源 ${c.source} · 历史 ${c.history.threads} 线程 / ${c.history.turns} 轮 · 最新 ${c.history.latestUpdatedAt ?? '—'}`)
  if (c.threads || c.turns) {
    console.log(`  区间 ${c.threads} 线程 / ${c.turns} 轮 · Token ${c.tokensUsed} · 状态 ${dist(c.status)} · 耗时 ${latency(c.turnLatencyMs)}`)
    for (const p of c.byProject) console.log(`  - ${p.project}: ${p.threads} 线程 · Token ${p.tokensUsed}`)
  }
  const o = r.orca
  console.log(`\n[Orca] ${o.state} · 历史 ${o.history.visibleItems} 可见项 · 最新 ${o.history.latestObservedAt ?? '—'}`)
  if (o.sessions) {
    console.log(`  会话 ${o.sessions} · 轮次 ${o.turns} · 工具 ${o.tools}（关联 ${o.linkedTurns}/${o.tools}） · 检查 ${o.checks} · 回取参数 ${o.pageArgs} · 平均轮时 ${o.avgTurnMs ?? '—'} ms`)
  }
  const f = r.fast
  console.log(`\n[Agent Fast] ${f.state} · 采集 ${f.enabled ? '开启' : '关闭'} · 分片 ${f.shards}`)
  if (f.events) {
    console.log(`  ${f.events} 次 · ${latency(f.latencyMs)} · 缓存命中 ${f.cacheHit}/${f.cacheLookup} · 输出 ${f.outputBytes} B · 失败/报错 ${f.failed}/${f.error}`)
    console.log(`  宿主 ${dist(f.byHost)} · 工具 ${dist(f.byKind)} · 回取字节差 平台未启用`)
  }
  const d = r.docsHarness
  console.log(`\n[Docs Harness] ${d.state} · 模式 ${d.discoveryMode}`)
  if (d.summary?.n) {
    console.log(`  有样本项目 ${d.covered}/${d.projectsCount} · ${line(d.summary)}`)
    for (const p of d.projects.filter(x => x.summary.n)) {
      console.log(`  - ${p.name ?? p.id}: ${line(p.summary)}`)
    }
  }
  console.log('\n[Hooks]')
  for (const [label, h] of [['PreToolUse', r.hooks.preToolUse], ['Stop', r.hooks.stop]]) {
    const errPart = Object.keys(h.errorTypes).length ? ` · 异常类型 ${dist(h.errorTypes)}` : ''
    console.log(`  ${label}: ${h.state} · ${h.n} 次 · ${latency(h.latencyMs)} · 原因 ${dist(h.reasonCodes)}${errPart}`)
  }
  console.log('\n边界说明')
  for (const item of r.limitations) console.log(' - ' + item)
}

export function main(args) {
  if (!args.length || args.length === 1 && args[0] === '--help' || args.length === 2 && args[0] === 'hosts' && args[1] === '--help') return console.log(help)
  let error = '参数无效，请查看 metrics --help'
  try {
    const v = options(args)
    if (v.modeCmd === 'hosts') {
      let registeredProjects = []
      let registryError = false
      if (!v['scan-dir']) {
        try {
          registeredProjects = registry(location(), { action: 'list' }).map((p, i) => ({ ...p, id: 'P' + (i + 1) }))
        } catch {
          registryError = true
        }
      }
      error = '无法生成跨宿主报表'
      const data = hostsReport(v.range, !v.json || v['include-names'], {
        registeredProjects,
        registryError,
        scanDir: v['scan-dir']
      })
      if (v.json) console.log(JSON.stringify(data))
      else displayHosts(data)
      return
    }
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
