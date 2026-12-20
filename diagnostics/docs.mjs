import {execFile} from 'node:child_process'
import {lstat, mkdtemp, realpath, rm} from 'node:fs/promises'
import {isAbsolute, join, relative, resolve, sep} from 'node:path'
import {fileURLToPath} from 'node:url'

const bridge = fileURLToPath(new URL('./docs-bridge.py', import.meta.url))
const tempRoot = process.platform === 'darwin' ? '/private/tmp' : '/tmp'

function empty(status, reason, exitCode = null, truncated = false) {
  return {status, reason, exitCode, truncated, warnings: [], data: null}
}

function inside(root, path) {
  const rel = relative(root, path)
  return rel !== '..' && !rel.startsWith('..' + sep) && !isAbsolute(rel)
}

async function interpreter(root) {
  // Only opt in to known system locations. Never search arbitrary PATH entries.
  const paths = new Set(process.env.PATH?.split(':'))
  for (const dir of ['/usr/bin', '/usr/local/bin', '/opt/homebrew/bin']) {
    if (!paths.has(dir)) continue
    const python = await realpath(join(dir, 'python3')).catch(() => null)
    if (python && !inside(root, python)) return python
  }
}

function decode(error, stdout, kind) {
  const code = error ? Number.isInteger(error.code) ? error.code : null : 0
  if (error?.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER')
    return empty('error', 'output_limit', code, true)
  if (error?.killed) return empty('timeout', 'timeout', code)
  if (error && code === null)
    return error.signal ? empty('error', 'signal') : empty('unavailable', 'python_unavailable')
  try {
    const {reason, data, warnings, truncated} = JSON.parse(stdout)
    if (code && reason === 'python_version') return empty('unavailable', reason, code)
    if (code && ['unsafe_access', 'controller_error', 'invalid_query'].includes(reason))
      return empty('error', reason, code)
    if (typeof truncated === 'boolean' && Array.isArray(warnings) &&
        warnings.every(w => typeof w === 'string') &&
        (kind === 'assets' ? data.checked && Array.isArray(data.failures) &&
          data.status === (code ? 'failed' : 'passed') :
          Array.isArray(data.refs) && data.refs.length <= 5 &&
          data.refs.every(ref => typeof ref === 'string' && ref.startsWith('docs/'))))
      return {status: code ? 'error' : 'ok', exitCode: code, data, warnings, truncated}
  } catch {
    // Never echo controller output, stderr or parser diagnostics.
  }
  return empty('invalid_json', 'invalid_response', code)
}

async function run(python, root, kind, query, timeout, maxBuffer) {
  const cwd = await mkdtemp(join(tempRoot, 'docs-diagnostics-'))
  try {
    return await new Promise(resolveResult => {
      const child = execFile(python, ['-IBS', '-X', 'utf8', '-X', 'pycache_prefix=' + cwd,
        bridge, root], {
        cwd, env: {HOME: cwd, TMPDIR: cwd, PATH: ''}, shell: false,
        timeout, maxBuffer, killSignal: 'SIGKILL',
      }, (error, stdout) => resolveResult(decode(error, stdout, kind)))
      child.stdin.on('error', () => {}) // Early exit is handled by execFile.
      child.stdin.end(JSON.stringify(query))
    })
  } finally {
    await rm(cwd, {recursive: true, force: true})
  }
}

async function inspect(target) {
  if (!isAbsolute(target) || target.split(sep).includes('..')) return empty('error', 'invalid_target')
  const root = await realpath(target)
  // Permit macOS system aliases for /tmp and /var, never a project link.
  const normalized = process.platform === 'darwin'
    ? resolve(target).replace(/^\/(tmp|var)(?=\/|$)/, '/private/$1') : resolve(target)
  if (normalized !== root || inside(root, tempRoot) || !(await lstat(root)).isDirectory())
    return empty('error', 'unsafe_target')
  for (const part of ['.docs-harness', '.docs-harness/config.json']) {
    const info = await lstat(join(root, part)).catch(err => {
      if (err.code !== 'ENOENT') throw err
    })
    if (!info) return empty('skipped', 'not_harness')
    if (part === '.docs-harness' ? !info.isDirectory() : !info.isFile() || info.nlink !== 1)
      return empty('error', 'unsafe_config')
  }
  for (const url of ['./docs-bridge.py', '../packages/docs-harness/scripts/harness.py']) {
    const path = fileURLToPath(new URL(url, import.meta.url))
    try {
      if (await realpath(path) !== path || !(await lstat(path)).isFile())
        return empty('error', 'unsafe_controller')
    } catch (error) {
      if (error.code === 'ENOENT') return empty('unavailable', 'missing_controller')
      throw error
    }
  }
  const python = await interpreter(root)
  return python ? {python, root} : empty('unavailable', 'python_unavailable')
}

export async function collectDocs({target, query, timeoutMs = 10000, maxBytes = 65536}) {
  const context = await inspect(target).catch(() => empty('error', 'invalid_target'))
  async function component(kind, input) {
    if (context.status) return {...context}
    if (![timeoutMs, maxBytes].every(n => Number.isInteger(n) && n > 0 && n <= 2147483647))
      return empty('error', 'invalid_limit')
    if (kind === 'knowledge' && (typeof input !== 'string' || input.length > 4096))
      return empty('error', 'invalid_query')
    return run(context.python, context.root, kind, input, timeoutMs, maxBytes)
      .catch(() => empty('error', 'execution_failed'))
  }
  const [assets, knowledge] = await Promise.all([
    component('assets', null),
    query === undefined ? empty('skipped', 'no_query') : component('knowledge', query),
  ])
  return {assets, knowledge}
}
