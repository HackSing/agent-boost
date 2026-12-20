// One disposable process per component. Only trusted controllers are imported.
import fs from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('../', import.meta.url))
const dist = 'packages/agent-fast/dist/'
const [kind, input] = process.argv.slice(2)

function fail(error) {
  process.stdout.write(JSON.stringify({ error }))
  process.exitCode = 1
}

function directory(path) {
  const dir = resolve(path)
  const normalized = process.platform === 'darwin' && /^\/(tmp|var)\//.test(dir) ? '/private' + dir : dir
  if (!inspect('/', normalized.slice(1), true)) throw Error()
  const canonical = fs.realpathSync.native(dir)
  if (dir === '/' || canonical !== normalized) throw Error()
  return canonical
}

// All relative paths are constants. Stop before traversing a symlink.
function inspect(base, path, folder = false) {
  let current = base
  const parts = path.split('/')
  for (const [i, part] of parts.entries()) {
    current = join(current, part)
    const stat = fs.lstatSync(current, { throwIfNoEntry: false })
    if (!stat) return null
    if (folder || i < parts.length - 1) {
      if (!stat.isDirectory()) throw Error()
    } else {
      if (!stat.isFile() || stat.nlink !== 1) throw Error()
      return stat
    }
  }
  return true
}

async function snapshot() {
  const bundle = dist + 'agent-fast.mjs'
  if (!inspect(root, bundle)) return fail('missing_build')
  const target = directory(input)
  // Fast reads manifests and Git metadata even with --no-cache. Project only
  // fixed names into a fresh layout, never file contents, scripts or .git.
  let sample = join(process.cwd(), 'sample')
  fs.mkdirSync(sample)
  for (const name of ['src', 'lib', 'app', 'test', 'tests', 'docs', 'scripts', 'packages', 'apps', 'cmd', 'internal']) {
    if (inspect(target, name, true)) fs.mkdirSync(join(sample, name))
  }
  for (const name of ['README.md', 'AGENTS.md', 'package.json', 'package-lock.json', 'pnpm-lock.yaml',
    'yarn.lock', 'bun.lock', 'tsconfig.json', 'pyproject.toml', 'requirements.txt', 'Cargo.toml',
    'go.mod', 'pom.xml', 'Makefile', 'Dockerfile', 'CMakeLists.txt', 'Gemfile']) {
    if (inspect(target, name)) fs.writeFileSync(join(sample, name), name.endsWith('.json') ? '{}' : '')
  }
  // Preserve a small amount of layout even for unfamiliar projects.
  // Do not forward arbitrary filenames, including names containing secrets.
  let capped = false
  const listing = fs.opendirSync(target)
  try {
    let count = 0
    for (let i = 0; i < 128 && count < 8; i++) {
      const entry = listing.readSync()
      if (!entry) break
      if (entry.name.startsWith('.') || entry.name === 'node_modules' ||
          fs.existsSync(join(sample, entry.name))) continue
      if (entry.isDirectory()) fs.mkdirSync(join(sample, 'directory-' + ++count))
      else if (entry.isFile()) fs.writeFileSync(join(sample, 'file-' + ++count), '')
    }
    capped = listing.readSync() !== null
  } finally { listing.closeSync() }
  // Carry the sampling limit in the private workspace name. The public
  // markdown replaces that name and the absolute temporary path with ".".
  if (capped) {
    fs.renameSync(sample, sample + '-capped')
    sample += '-capped'
  }
  const { runMainCli } = await import('../packages/agent-fast/dist/agent-fast.mjs')
  process.exitCode = await runMainCli(['snapshot', '--cwd', sample, '--no-cache', '--json'])
}

function readConfig(home, file, stat) {
  const fd = fs.openSync(join(home, file), fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK)
  try {
    const actual = fs.fstatSync(fd)
    if (!actual.isFile() || actual.nlink !== 1 || actual.ino !== stat.ino || actual.dev !== stat.dev ||
        actual.size !== stat.size) throw Error()
    const bytes = Buffer.alloc(stat.size + 1)
    if (fs.readSync(fd, bytes) !== stat.size) throw Error()
    return new TextDecoder('utf8', { fatal: true }).decode(bytes.subarray(0, stat.size))
  } finally { fs.closeSync(fd) }
}

async function doctor() {
  const home = directory(input)
  for (const name of ['cli', 'planner', 'transaction', 'transaction-storage', 'plugin-snapshot',
    'antigravity', 'antigravity-audit']) {
    if (!inspect(root, 'installer/' + name + '.mjs')) return fail('missing_controller')
  }
  for (const path of ['.agent-fast-installer/key', '.agent-fast-installer/manifest.json']) {
    if (inspect(home, path)?.size > 8 * 1024 * 1024) return fail('input_too_large')
  }
  // Doctor reports presence and ownership only. Check syntax separately.
  for (const file of ['.codex/hooks.json', '.codex/config.toml']) {
    const stat = inspect(home, file)
    if (!stat) continue
    if (stat.size > 1024 * 1024) return fail('input_too_large')
    const json = file.endsWith('.json')
    if (!json && !inspect(root, dist + 'planning/index.mjs')) return fail('missing_build')
    const parse = json ? (await import('../installer/planner.mjs')).parseJson :
      (await import('../packages/agent-fast/dist/planning/index.mjs')).parseToml
    const text = readConfig(home, file, stat)
    try {
      const doc = json ? parse(text, file) : parse(text, { integersAsBigInt: true })
      if ('hooks' in doc && (!doc.hooks || typeof doc.hooks !== 'object' || Array.isArray(doc.hooks))) throw Error()
      if (json && doc.hooks && Object.values(doc.hooks).some(groups =>
        !Array.isArray(groups) || groups.some(group => !Array.isArray(group?.hooks)))) throw Error()
    } catch { return fail('invalid_config') }
  }
  const { main } = await import('../installer/cli.mjs')
  const { code, output } = await main(['doctor', '--module', 'both', '--host', 'codex', '--home', home, '--json'])
  process.stdout.write(output)
  process.exitCode = code
}

try {
  if (kind === 'snapshot') await snapshot()
  else if (kind === 'host') await doctor()
  else fail('invalid_input')
} catch { fail('unsafe_input') }
