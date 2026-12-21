import fs from 'node:fs'
import { homedir } from 'node:os'
import { isAbsolute, join, parse, relative, resolve, sep } from 'node:path'

const IS_WIN = process.platform === 'win32'
const HAS_POSIX_UID = typeof process.getuid === 'function'

function isUnc(value) {
  return typeof value === 'string' && /^[/\\]{2}/.test(value)
}

function normKey(value) {
  return IS_WIN ? value.toLowerCase() : value
}

function hasParentSegment(value) {
  return value.split(/[/\\]/).includes('..')
}

function isNestedPath(parent, child) {
  const p = normKey(parent)
  const c = normKey(child)
  const boundary = p.endsWith(sep) ? p : p + sep
  return c === p || c.startsWith(boundary)
}

function safeRealpath(path) {
  return fs.realpathSync.native(path)
}

function check(ok, message) {
  if (!ok) throw new Error(message)
}

function clean(value) {
  return typeof value === 'string' && value.trim() && value.isWellFormed() &&
    !/[\p{Cc}\p{Cf}]/u.test(value)
}

function inspect(path) {
  return fs.lstatSync(path, { throwIfNoEntry: false })
}

export function location() {
  const rawHome = process.env.HOME || (IS_WIN ? (process.env.USERPROFILE || homedir()) : '')
  check(clean(rawHome) && isAbsolute(rawHome) && !isUnc(rawHome) && !hasParentSegment(rawHome), '需要绝对 HOME')
  const home = resolve(rawHome)
  const real = safeRealpath(home)
  const alias = process.platform === 'darwin' && /^\/(tmp|var)\//.test(rawHome) &&
    real === '/private' + home
  const stat = inspect(real)
  const rootPath = parse(real).root
  check((normKey(real) === normKey(home) || alias) && normKey(real) !== normKey(rootPath) && stat?.isDirectory() &&
    (!HAS_POSIX_UID || (stat.uid === process.getuid() && !(stat.mode & 0o022))), 'HOME 不安全')
  return join(real, '.agent-fast-downstreams', 'projects.json')
}

function shape(obj, keys) {
  return obj && typeof obj === 'object' && Object.keys(obj).length === keys.length &&
    keys.every(key => Object.hasOwn(obj, key))
}

function validate(data, dir) {
  check(shape(data, ['version', 'projects']) && data.version === 1 &&
    Array.isArray(data.projects), '无效清单或未知版本')
  const names = new Set()
  const paths = new Set()
  for (const item of data.projects) {
    check(shape(item, ['name', 'path', 'group']), '无效登记')
    const { name, path, group } = item
    check(clean(name) && !name.startsWith('-') && name === name.trim() &&
      (group === null || (clean(group) && !group.startsWith('-') && group === group.trim())),
    '名称或分组无效')
    check(clean(path) && isAbsolute(path) && !isUnc(path) && normKey(resolve(path)) === normKey(path) &&
      normKey(path) !== normKey(parse(path).root) &&
      !isNestedPath(dir, path) && !isNestedPath(path, dir), '项目路径无效或与清单重叠')
    const pkey = normKey(path)
    check(!names.has(name), '名称重复')
    check(!paths.has(pkey), '路径重复')
    names.add(name)
    paths.add(pkey)
  }
  return data.projects
}

function read(file, dir) {
  const stat = inspect(file)
  if (!stat) return []
  check(stat.isFile() && !stat.isSymbolicLink() && stat.nlink === 1 &&
    (!HAS_POSIX_UID || (stat.uid === process.getuid() && !(stat.mode & 0o077))), '清单文件不安全')
  check(normKey(safeRealpath(file)) === normKey(resolve(file)), '清单文件不安全')
  const fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0))
  try {
    const source = new TextDecoder('utf8', { fatal: true }).decode(fs.readFileSync(fd))
    return validate(JSON.parse(source), dir)
  } finally {
    fs.closeSync(fd)
  }
}

function mutate(projects, { action, name, path, group }) {
  const index = projects.findIndex(item => item.name === name)
  if (action === 'add') {
    check(index === -1, '名称重复')
    projects.push({ name, path: null, group: null })
  } else {
    check(index !== -1, '未登记该名称')
    if (action === 'remove') return projects.splice(index, 1)[0]
  }
  const item = action === 'add' ? projects.at(-1) : projects[index]
  if (group !== undefined) item.group = group
  if (path !== undefined) {
    check(clean(path) && isAbsolute(path) && !isUnc(path) && !hasParentSegment(path), '请提供绝对路径')
    item.path = safeRealpath(path)
    const target = inspect(item.path)
    check(target.isDirectory(), '项目必须是目录')
    for (const other of projects) {
      if (other === item) continue
      try {
        const stat = inspect(other.path)
        check(!stat || stat.dev !== target.dev || stat.ino !== target.ino, '路径重复')
      } catch (error) {
        if (error.code !== 'ENOTDIR') throw error
      }
    }
  }
  return item
}

export function registry(file, options) {
  const dir = resolve(file, '..')
  const writing = ['add', 'update', 'remove'].includes(options.action)
  if (!inspect(dir)) {
    if (!writing) return []
    check(options.action === 'add', '未登记该名称')
    fs.mkdirSync(dir, { mode: 0o700 })
  }
  const stat = inspect(dir)
  check(stat.isDirectory() && !stat.isSymbolicLink() &&
    (!HAS_POSIX_UID || (stat.uid === process.getuid() && !(stat.mode & 0o077))),
  '清单目录不安全')
  if (!writing) return read(file, dir)

  // The exclusive staging file also serializes read-modify-write across CLI processes.
  const pending = file + '.pending'
  const fd = fs.openSync(pending, 'wx', 0o600)
  let committed = false
  try {
    const projects = read(file, dir)
    const item = mutate(projects, options)
    const data = { version: 1, projects }
    validate(data, dir)
    fs.writeFileSync(fd, JSON.stringify(data, null, 2) + '\n')
    fs.fsyncSync(fd)
    fs.renameSync(pending, file)
    committed = true
    return [item]
  } finally {
    fs.closeSync(fd)
    if (!committed) fs.unlinkSync(pending)
  }
}

export function status({ path }) {
  try {
    if (!path || isUnc(path) || !isAbsolute(path)) return { state: 'invalid' }
    const normalized = resolve(path)
    const { root } = parse(normalized)
    let current = root
    const parts = relative(root, normalized).split(sep).filter(Boolean)
    const rootStat = inspect(current)
    if (!rootStat) return { state: 'missing' }
    if (!rootStat.isDirectory()) return { state: 'invalid' }
    for (const part of parts) {
      current = join(current, part)
      const stat = inspect(current)
      if (!stat) return { state: 'missing' }
      if (!stat.isDirectory()) return { state: 'invalid' }
    }
    const git = inspect(join(normalized, '.git'))
    const docs = inspect(join(normalized, '.docs-harness'))
    return {
      state: 'directory',
      gitMarker: Boolean(git?.isFile() || git?.isDirectory()),
      docsConfig: Boolean(docs?.isDirectory() && inspect(join(normalized, '.docs-harness/config.json'))?.isFile())
    }
  } catch (error) {
    return { state: 'unavailable', reason: error.code }
  }
}
