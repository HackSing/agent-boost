import { providerHints, verifyProvider, switchNotice, generatedRule, copiedRule } from './antigravity.mjs'
import { lstat, realpath } from 'node:fs/promises'
import { execute as transact, uuid } from './transaction.mjs'
import { knownPath, supports } from './transaction-storage.mjs'
import { homedir } from 'node:os'
import { isAbsolute, join, parse, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

// Representative files only. Their existence says nothing about hook ownership.
const files = {
  codex: { shared: ['.codex/config.toml', '.codex/hooks.json'] },
  claude: { shared: ['.claude/settings.json'], fast: ['.claude.json'] },
  dsh: { shared: ['.dsh/cordis.patch.yml'], docs: ['.dsh/docs-harness/stop-hook-plugin.mjs'] },
  antigravity: {
    fast: ['.gemini/config/plugins/agent-fast/plugin.json', '.gemini/config/config.json'],
    docs: ['.gemini/config/hooks.json']
  },
  pi: { fast: ['.pi/agent/extensions/agent-fast-snapshot.ts', '.pi/agent/skills/agent-fast/SKILL.md'] },
  qoder: { docs: ['.qoder/settings.json', '.qoder-cn/settings.json'] },
  zcode: { docs: ['.zcode/cli/config.json'] }
}
const usage = `node installer/cli.mjs install|uninstall|doctor --host HOST --module fast|docs|both [--home ABS] [--json]
node installer/cli.mjs rollback --id ID [--home ABS] [--json]
Hosts: ${Object.keys(files).join(', ')}. pi supports fast only. qoder and zcode support docs only.
Use --replace-agy-fast only with install --host antigravity --module fast|both.
Preview by default. Add --apply to install, uninstall or rollback. Doctor checks local files only.`
const actions = ['install', 'uninstall', 'doctor', 'rollback']
const validId = id => typeof id === 'string' && uuid.test(id)
class UsageError extends Error {}

async function optionsFor([action, ...args]) {
  if (!actions.includes(action)) throw new UsageError('invalid_action')
  const options = { action }
  const allowed = action === 'rollback' ? ['--id'] : ['--host', '--module']
  allowed.push('--home', '--json')
  if (action === 'install') allowed.push('--replace-agy-fast')
  if (action !== 'doctor') allowed.push('--apply')
  for (let i = 0; i < args.length; i++) {
    const flag = args[i]
    const key = flag.slice(2)
    if (!allowed.includes(flag) || Object.hasOwn(options, key)) throw new UsageError('invalid_option')
    const value = ['--apply', '--json', '--replace-agy-fast'].includes(flag) || args[++i]
    if (!value || (typeof value === 'string' && value.startsWith('-'))) throw new UsageError('missing_value')
    options[key] = value
  }
  delete options.json
  options.apply ??= false
  const { host, module, id } = options
  if (action === 'rollback') {
    if (!validId(id)) throw new UsageError('invalid_id')
  } else {
    if (!Object.hasOwn(files, host)) throw new UsageError('invalid_host')
    if (!['fast', 'docs', 'both'].includes(module)) throw new UsageError('invalid_module')
    if (!supports(host, module)) throw new UsageError('unsupported_module')
  }
  if (options['replace-agy-fast']) {
    if (host !== 'antigravity' || module === 'docs') throw new UsageError('invalid_option')
    options.replaceAgyFast = true
    delete options['replace-agy-fast']
  }
  const home = options.home ?? homedir()
  if (!isAbsolute(home) || /[\x00-\x1f\x7f]/.test(home) || home.split(/[\\/]/).includes('..')) {
    throw new UsageError('invalid_home')
  }
  try {
    const dir = resolve(home)
    if (!(await lstat(dir)).isDirectory()) throw new Error()
    const canonical = await realpath(dir)
    if (canonical === parse(canonical).root) throw new Error()
    // macOS uses system aliases for temporary homes.
    if (dir !== canonical && !(process.platform === 'darwin' &&
      /^\/(tmp|var)\//.test(dir) && canonical === '/private' + dir)) throw new Error()
    options.home = canonical
  } catch {
    throw new UsageError('invalid_home')
  }
  return options
}

async function present(home, path) {
  let current = home
  const parts = path.split('/')
  for (const [index, part] of parts.entries()) {
    current = join(current, part)
    try {
      const stat = await lstat(current)
      if (index === parts.length - 1 ? !stat.isFile() : !stat.isDirectory()) throw new Error()
    } catch (error) {
      if (error.code === 'ENOENT') return false
      throw error
    }
  }
  return true
}

async function diagnose({ host, module, home }) {
  const configuration = []
  for (const [owner, paths] of Object.entries(files[host])) {
    if (owner !== 'shared' && module !== 'both' && module !== owner) continue
    for (const path of paths) configuration.push({ path, present: await present(home, path) })
  }
  return { ok: true, action: 'doctor', applied: false, changes: [], host, module,
    configuration, trust: 'unverified', loaded: 'not_queried', runtime: 'untested' }
}

async function dependencies() {
  const { planInstall } = await import('./planner.mjs')
  return { execute: transact, planInstall }
}

async function run(options, adapters) {
  const { execute, planInstall } = adapters ?? await dependencies()
  const result = await execute(options, planInstall)
  if (result.ok !== true) {
    const reason = result.error ?? ''
    const error = Object.hasOwn(providerHints, reason) ? reason
      : /^conflict at |^recovery conflict/.test(reason) ? 'managed_file_changed'
      : /^unknown transaction/.test(reason) ? 'unknown_transaction'
      : /^interrupted transaction/.test(reason) ? 'recovery_required'
      : /^home lock/.test(reason) ? 'lock_unavailable'
      : /^manifest integrity/.test(reason) ? 'invalid_manifest'
      : /^missing runtime/.test(reason) ? 'missing_runtime'
      : /^configuration conflict|^unmanaged file/.test(reason) ? 'configuration_conflict'
      : /^unsafe /.test(reason) ? 'unsafe_path'
      : 'operation_failed'
    const failure = { ok: false, action: options.action, applied: false, changes: [], error, hint: hints[error] }
    const path = /^(?:recovery conflict|conflict|unmanaged file) at (.+)$/.exec(reason)?.[1]
    if (knownPath(path)) failure.path = path
    return failure
  }
  if (options.action === 'doctor') return { ...await diagnose(options), managed: result.managed }
  if (typeof result.applied !== 'boolean' || !Array.isArray(result.changes) ||
      (!options.apply && result.applied) ||
      (options.apply && result.changes.length && (!result.applied || !validId(result.id)))) {
    throw new Error()
  }
  // Never serialize planner buffers, free-form warnings, exception messages or backups.
  const changes = result.changes.map(change => {
    const path = change?.path
    if (!knownPath(path)) throw new Error()
    return ['create','update','delete'].includes(change.type) ? { path, type: change.type } : { path }
  })
  const output = { ok: true, action: options.action, applied: result.applied, changes }
  if (result.applied && validId(result.id)) output.id = result.id
  if (result.recovered === true) output.recovered = true
  if (result.warnings?.length) {
    output.warningCount = result.warnings.length
    const warnings = result.warnings.filter(message => safeWarnings.has(message))
    if (warnings.length) output.warnings = warnings
  }
  return output
}

const safeWarnings = new Set([
  verifyProvider, switchNotice, generatedRule, copiedRule,
  'DSH_HOME override ignored. This plan only manages .dsh under the selected home.',
  'Open a new DSH session to load changes under the selected home/.dsh.',
  'agent-fast remains disabled.',
  'Plugin activation is manual. Check for legacy agy-fast before enabling agent-fast.',
  'Ensure the selected home/.local/bin is on PATH.',
  'SessionStart remains disabled.',
  'Codex Stop remains disabled.',
  'plan-root-cause-challenge remains disabled.',
  'docs-harness-context-budget remains disabled.',
  'Optional agy-fast download and plugin management skipped.',
  'ZCode hooks remain disabled.'
])

const hints = {
  ...providerHints,
  missing_runtime: 'Restore the Docs Harness scripts and run npm run build at the repository root.',
  configuration_conflict: 'Check Python 3.9+ and host configuration syntax. Back up custom entries and use the original installer for legacy files. Automatic migration is disabled.',
  managed_file_changed: 'Save local edits separately. Compare managed files with the installed version before retrying.',
  unknown_transaction: 'Use the transaction ID and home from the original apply.',
  recovery_required: 'Review installer/transaction.md before retrying with --apply.',
  lock_unavailable: 'Wait for the previous operation and check local loopback access.',
  invalid_manifest: 'Keep the private ledger and key together. Restore only from a trusted backup.',
  unsafe_path: 'Check ownership, permissions and links under the selected home.',
  operation_failed: 'Run npm run build and check Python 3.9+. Review existing host configuration. Use the original installer to remove conflicting legacy entries after backing up.'
}

function format(result) {
  if (result.help) return usage
  if (!result.ok) return [result.error, result.path, result.hint ?? '(see --help)'].filter(Boolean).join(' ')
  if (result.configuration) {
    return [...result.configuration.map(c => c.path + (c.present ? ' present' : ' missing')),
      'Managed modules ' + (result.managed.join(', ') || 'none'),
      'Trust unverified. Host loading not queried. Runtime untested.'].join('\n')
  }
  const status = result.applied ? ' applied' : result.changes.length ? ' preview' : ' unchanged'
  return [result.action + status + ' (' + result.changes.length + ')',
    ...result.changes.map(c => [c.type, c.path].filter(Boolean).join(' ')), result.id && 'Transaction ' + result.id,
    result.recovered && 'Recovered interrupted transaction', ...(result.warnings ?? []),
    result.warningCount && 'Warnings ' + result.warningCount].filter(Boolean).join('\n')
}

export async function main(argv, adapters) {
  const json = argv.includes('--json')
  let result
  let code = 0
  try {
    const help = argv.filter(arg => arg !== '--json')
    if (help.length === 1 && ['--help', '-h'].includes(help[0]) && argv.length <= 2) {
      result = { ok: true, action: 'help', applied: false, changes: [], help: usage }
    } else {
      result = await run(await optionsFor(argv), adapters)
      if (!result.ok) code = 1
    }
  } catch (error) {
    code = error instanceof UsageError ? 2 : 1
    result = { ok: false, action: actions.includes(argv[0]) ? argv[0] : null,
      applied: false, changes: [], error: code === 2 ? error.message :
        error?.code === 'ERR_MODULE_NOT_FOUND' ? 'installer_unavailable' : 'operation_failed' }
  }
  return { code, output: json ? JSON.stringify(result) : format(result) }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const args = process.argv.slice(2)
  const { code, output } = await main(args)
  const stream = code && !args.includes('--json') ? process.stderr : process.stdout
  stream.write(output + '\n')
  process.exitCode = code
}
