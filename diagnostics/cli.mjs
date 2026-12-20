import { lstat, realpath } from 'node:fs/promises'
import { isAbsolute, join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

const help = `用法：node diagnostics/cli.mjs --target ABS [--host codex --home ABS] [--query 文本] [--json]
只读检查项目快照与文档资产。ABS 为现有目录的绝对路径。
仅显式指定宿主和主目录时检查 Codex，仅指定查询时检索知识。`
const timeoutMs = 10000
const maxBytes = 65536
const sources = {
  snapshot: 'agent-fast/snapshot', host: 'agent-fast/codex',
  assets: 'docs-harness/assets', knowledge: 'docs-harness/knowledge'
}
const labels = { snapshot: '匿名根目录快照', host: 'Codex 配置与账本', assets: '文档资产快速检查', knowledge: '知识引用（含忽略文件）' }
const states = {
  ok: '完成', skipped: '未请求', unavailable: '不可用', error: '失败',
  timeout: '超时', invalid_json: '输出无效', degraded: '降级'
}

async function directory(value) {
  if (!isAbsolute(value) || value.split(/[\\/]/).includes('..')) throw new Error()
  let dir = resolve(value)
  // Match the installer exception for macOS temporary directories.
  if (process.platform === 'darwin' && /^\/(tmp|var)\//.test(dir)) dir = '/private' + dir
  // Neither a target nor an explicit host may contain the scratch directory.
  const scratch = process.platform === 'darwin' ? '/private/tmp' : '/tmp'
  if (dir === '/' || dir === scratch || scratch.startsWith(dir + '/')) throw new Error()
  let current = '/'
  for (const part of dir.slice(1).split('/')) {
    current = join(current, part)
    if (!(await lstat(current)).isDirectory()) throw new Error()
  }
  if (await realpath(dir) !== dir) throw new Error()
  return dir
}

async function parse(argv) {
  const options = {}
  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i]
    if (!['--target', '--home', '--host', '--query', '--json'].includes(flag)) throw new Error()
    const key = flag.slice(2)
    if (Object.hasOwn(options, key)) throw new Error()
    if (key === 'json') options.json = true
    else {
      const value = argv[++i]
      if (!value?.trim() || value.trimStart().startsWith('-') || /\p{Cc}/u.test(value) ||
          Buffer.byteLength(value) > 4096) throw new Error()
      options[key] = value
    }
  }
  if (options.host || options.home) {
    if (options.host !== 'codex' || !options.home) throw new Error()
    options.home = await directory(options.home)
  }
  options.target = await directory(options.target)
  return options
}

function empty(status, warning, exitCode = null, truncated = false) {
  return { status, exitCode, truncated, warnings: warning ? [warning] : [], data: null }
}

// Collectors own redaction and process limits. Never forward extra fields (e.g. stderr).
function validate(value, source) {
  const { status, exitCode, truncated, warnings, data, reason } = value ?? {}
  const code = Number.isInteger(exitCode) && exitCode >= 0 && exitCode <= 255 ? exitCode : null
  if (status === 'skipped' && reason === 'not_harness' && source.startsWith('docs-harness/')) {
    return { ...empty('skipped'), reason }
  }
  if (!['ok', 'error', 'timeout', 'invalid_json', 'unavailable'].includes(status) ||
      code !== exitCode || typeof truncated !== 'boolean' ||
      !Array.isArray(warnings) || !warnings.every(w => typeof w === 'string') ||
      data === undefined || (status === 'ok' && (code !== 0 || data === null))) {
    return empty('error', 'invalid_component', code, truncated === true)
  }
  const result = { status, exitCode, truncated, warnings: [...new Set(warnings)], data }
  if (typeof reason === 'string' && /^[a-z0-9_-]{1,64}$/i.test(reason)) result.reason = reason
  if (status === 'ok' && truncated) result.status = 'error'
  if (Buffer.byteLength(JSON.stringify({ ...result, source }, (_, field) => {
    if (typeof field === 'number' && !Number.isFinite(field) ||
        ['function', 'symbol', 'undefined'].includes(typeof field)) throw new Error()
    return field
  })) > maxBytes) {
    return empty(status === 'ok' ? 'error' : status, 'output_limit', code, true)
  }
  return result
}

async function collect(load, args, keys) {
  try {
    const run = await load()
    const results = await run({ ...args, timeoutMs, maxBytes })
    return keys.map(key => {
      try { return validate(results?.[key], sources[key]) }
      catch { return empty('error', 'invalid_component') }
    })
  } catch (error) {
    return keys.map(() => error?.code === 'ERR_MODULE_NOT_FOUND'
      ? empty('unavailable', 'module_missing') : empty('error', 'collector_failed'))
  }
}

function render({ status, components }) {
  const lines = ['只读诊断：' + states[status]]
  const warnings = new Set()
  for (const [key, item] of Object.entries(components)) {
    if (item.status === 'skipped') {
      if (item.reason === 'not_harness' && key === 'assets') lines.push('未检测到 Harness，跳过文档诊断')
      continue
    }
    const code = item.exitCode ? '（退出码 ' + item.exitCode + '）' : ''
    let detail = ''
    if (key === 'assets' && Number.isInteger(item.data?.failureCount)) detail = '，违规 ' + item.data.failureCount + ' 项'
    if (key === 'knowledge' && Array.isArray(item.data?.refs)) detail = '，' + item.data.refs.length + ' 条'
    if (key === 'snapshot' && item.warnings.includes('snapshot_capped')) detail += '，根目录采样已达上限'
    if (key === 'knowledge' && Number.isSafeInteger(item.data?.omitted) && item.data.omitted > 0)
      detail += '，已省略 ' + item.data.omitted + ' 条'
    if (key === 'host' && item.status === 'ok') detail = '，未验证信任或加载'
    lines.push(labels[key] + '：' + states[item.status] + code + detail + (item.truncated ? '，已截断' : ''))
    for (const warning of item.warnings) warnings.add(warning)
  }
  if (warnings.size) lines.push('共 ' + warnings.size + ' 条不同提示，详情见 --json')
  return lines.join('\n')
}

export async function main(argv, {
  fast = async () => (await import('./fast.mjs')).collectFast,
  docs = async () => (await import('./docs.mjs')).collectDocs,
  write = console.log
} = {}) {
  if (argv.length === 1 && argv[0] === '--help') {
    write(help)
    return 0
  }
  let options
  try { options = await parse(argv) }
  catch {
    write(argv.includes('--json') ? JSON.stringify({
      version: 1, status: 'error', reason: 'invalid_arguments',
      components: Object.fromEntries(Object.entries(sources).map(([key, source]) =>
        [key, { source, ...empty('skipped') }]))
    }) : '参数或目录无效。' + help)
    return 2
  }
  const { target, host, home, query } = options
  const [[snapshot, hostResult], [assets, knowledge]] = await Promise.all([
    collect(fast, { target, host, home }, host ? ['snapshot', 'host'] : ['snapshot']),
    collect(docs, { target, query }, query ? ['assets', 'knowledge'] : ['assets'])
  ])
  const components = { snapshot, host: hostResult ?? empty('skipped'), assets, knowledge: knowledge ?? empty('skipped') }
  for (const [key, value] of Object.entries(components)) value.source = sources[key]
  const items = Object.values(components)
  const failed = items.some(item => ['error', 'timeout', 'invalid_json'].includes(item.status))
  const degraded = items.some(item => item.status === 'unavailable' || item.reason === 'not_harness' || item.truncated || item.warnings.length)
  const status = failed || !items.some(item => item.status === 'ok') ? 'error' : degraded ? 'degraded' : 'ok'
  const report = { version: 1, status, components }
  write(options.json ? JSON.stringify(report) : render(report))
  return status === 'error' ? 1 : 0
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = await main(process.argv.slice(2))
}
