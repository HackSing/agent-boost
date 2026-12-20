import { spawn } from 'node:child_process'
import { lstat, mkdtemp, realpath, rm } from 'node:fs/promises'
import { isAbsolute, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const worker = fileURLToPath(new URL('./fast-worker.mjs', import.meta.url))
const result = (status, warnings = [], exitCode = null, truncated = false, data = null) =>
  ({ status, exitCode, truncated, warnings, data })

function decode(kind, bytes, code) {
  let value
  try { value = JSON.parse(bytes.toString('utf8')) } catch {
    return result(code ? 'error' : 'invalid_json', ['invalid_output'], code)
  }
  const capped = kind === 'snapshot' && typeof value?.workspaceDir === 'string' && value.workspaceDir.endsWith('/sample-capped')
  if (kind === 'snapshot' && code === 1 && value?.ok === false && value.markdown === '') {
    return result('unavailable', ['no_snapshot'], code)
  }
  if (code !== 0) {
    const reasons = ['missing_build', 'missing_controller', 'unsafe_input', 'invalid_config',
      'input_too_large', 'invalid_manifest', 'managed_file_changed', 'lock_unavailable',
      'recovery_required', 'unsafe_path', 'invalid_home', 'installer_unavailable']
    const reason = reasons.includes(value?.error) ? value.error : 'controller_failed'
    const unavailable = ['missing_build', 'missing_controller', 'installer_unavailable'].includes(reason)
    return result(unavailable ? 'unavailable' : 'error', [reason], code, reason === 'input_too_large')
  }
  if (kind === 'snapshot' && value?.ok === true && value.cacheHit === false &&
      typeof value.markdown === 'string' && value.markdown.startsWith('[agent-fast startup snapshot] Workspace: ') &&
      value.bytes === Buffer.byteLength(value.markdown)) {
    const markdown = value.markdown.replace(/Workspace: [^\n]+/, 'Workspace: .')
    if (/timed out/i.test(markdown)) return result('timeout', ['snapshot_timeout'], code)
    const truncated = /capped\]|truncated/i.test(markdown)
    const warnings = ['static_root_sample_anonymized', 'git_disabled']
    if (capped || /more top-level entries/i.test(markdown)) warnings.push('snapshot_capped')
    if (truncated) warnings.push('snapshot_truncated')
    return result('ok', warnings, code, truncated, { markdown, bytes: Buffer.byteLength(markdown), cacheHit: false })
  }
  if (kind === 'host' && value?.ok === true && value.action === 'doctor' &&
      value.applied === false && value.host === 'codex' && value.module === 'both' &&
      Array.isArray(value.managed) && value.managed.every(m => ['fast', 'docs'].includes(m)) &&
      Array.isArray(value.configuration) && value.configuration.length === 2 &&
      value.configuration.every((item, i) => item?.path === ['.codex/config.toml', '.codex/hooks.json'][i] &&
        typeof item.present === 'boolean')) {
    return result('ok', [], code, false, {
      host: 'codex', managed: value.managed,
      configuration: value.configuration.map(({ path, present }) => ({ path, present })),
      trust: 'unverified', loaded: 'not_queried', runtime: 'untested'
    })
  }
  return result('invalid_json', ['invalid_output'], code)
}

function run(kind, input, cwd, timeoutMs, maxBytes) {
  return new Promise(resolveResult => {
    // Even rev-parse must not run. GIT_DIR also disables Fast's upward .git search.
    const disabled = join(cwd, 'disabled')
    const child = spawn(process.execPath, ['--max-old-space-size=128', worker, kind, input], {
      shell: false, cwd, stdio: ['ignore', 'pipe', 'ignore'],
      env: { HOME: cwd, TMPDIR: cwd, PATH: disabled, GIT_DIR: disabled, GIT_OPTIONAL_LOCKS: '0' }
    })
    let size = 0
    const chunks = []
    let failure
    function stop(reason) {
      failure ??= reason
      child.kill('SIGKILL')
    }
    const timer = setTimeout(() => stop('timeout'), timeoutMs)
    child.stdout.on('data', chunk => {
      size += chunk.length
      if (size > maxBytes) stop('output_limit')
      else chunks.push(chunk)
    })
    child.stdout.on('error', () => stop('read_failed'))
    child.on('error', () => { failure ??= 'spawn_failed' })
    child.on('close', (code, signal) => {
      clearTimeout(timer)
      if (failure || signal) {
        resolveResult(result(failure === 'timeout' ? 'timeout' : 'error',
          [failure ?? 'terminated'], code, failure === 'output_limit'))
      } else resolveResult(decode(kind, Buffer.concat(chunks), code))
    })
  })
}

export async function collectFast({ target, host, home, timeoutMs = 10000, maxBytes = 65536 }) {
  async function collect(kind, input) {
    if (typeof input !== 'string' || !isAbsolute(input) || /[\x00-\x1f\x7f]/.test(input) ||
        input.split(/[\\/]/).includes('..') || !Number.isSafeInteger(timeoutMs) || timeoutMs < 1 ||
        timeoutMs > 2147483647 || !Number.isSafeInteger(maxBytes) || maxBytes < 1) {
      return result('error', ['invalid_input'])
    }
    try {
      if (!(await lstat(worker)).isFile()) return result('error', ['unsafe_input'])
      // Ignore caller-controlled TMPDIR, which could itself be the target.
      const roots = [target, home].filter(p => typeof p === 'string' && isAbsolute(p)).map(p => resolve(p))
      let base
      for (const path of ['/tmp', '/var/tmp']) {
        const dir = await realpath(path)
        if (roots.every(root => root !== dir && !dir.startsWith(root + '/') && root !== path)) {
          base = dir
          break
        }
      }
      if (!base) return result('error', ['unsafe_temp_root'])
      const cwd = await mkdtemp(join(base, 'fast-diagnostics-'))
      try { return await run(kind, input, cwd, timeoutMs, maxBytes) }
      finally { await rm(cwd, { recursive: true, force: true }) }
    } catch { return result('error', ['isolation_failed']) }
  }
  const [snapshot, diagnosis] = await Promise.all([
    collect('snapshot', target),
    host === undefined && home === undefined ? result('skipped') :
      host === 'codex' && home !== undefined ? collect('host', home) : result('error', ['invalid_host_pair'])
  ])
  return { snapshot, host: diagnosis }
}
