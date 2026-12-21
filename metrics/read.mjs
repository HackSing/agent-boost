import fs from 'node:fs'
import { join } from 'node:path'

function reason(error) {
  if (['EPERM', 'EACCES'].includes(error.code)) return '无权限'
  if (error.code === 'ELOOP') return '不安全链接或类型'
  return '读取失败'
}

function inspect(path, directory) {
  const stat = fs.lstatSync(path, { throwIfNoEntry: false })
  if (!stat) return
  if (directory ? !stat.isDirectory() : !stat.isFile() || stat.nlink !== 1)
    throw Object.assign(new Error(), { code: 'ELOOP' })
  return stat
}

// Recheck the entire chain before reading from the descriptor.
function read(path, consume) {
  const before = inspect(path, false)
  if (!before) return false
  const fd = fs.openSync(path, fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK | fs.constants.O_RDONLY)
  try {
    const stat = fs.fstatSync(fd)
    if (stat.dev !== before.dev || stat.ino !== before.ino || stat.nlink !== 1 ||
        fs.realpathSync.native(path) !== path) throw Object.assign(new Error(), { code: 'ELOOP' })
    consume(fd, stat.size)
    return true
  } finally {
    fs.closeSync(fd)
  }
}

function config(path) {
  let state = '无配置'
  try {
    read(path, (fd, size) => {
      state = '配置异常'
      if (size > 1024 * 1024) return
      const buf = Buffer.alloc(size)
      if (fs.readSync(fd, buf) !== size) return
      const enabled = JSON.parse(new TextDecoder('utf8', { fatal: true }).decode(buf))?.usage_log?.enabled
      state = enabled === true ? '开启' : enabled === false ? '关闭' : '未明确开启'
    })
  } catch (error) {
    if (!(error instanceof SyntaxError || error instanceof TypeError)) state = reason(error)
  }
  return state
}

function lines(fd, remaining, accept) {
  const buf = Buffer.alloc(65536)
  const line = Buffer.alloc(65536)
  let length = 0
  while (remaining) {
    const n = fs.readSync(fd, buf, 0, Math.min(remaining, buf.length))
    if (!n) throw new Error()
    remaining -= n
    for (let i = 0; i < n; i++) {
      if (buf[i] === 10) {
        accept(length > line.length ? null : line.subarray(0, length))
        length = 0
      } else if (length <= line.length) line[length++] = buf[i]
    }
  }
  if (length) accept(null) // v1 writer always terminates a record with LF
}

export function scan(root, seen, accept) {
  const info = { logging: '未知', shards: 0, issues: {} }
  function issue(label) {
    info.issues[label] = (info.issues[label] ?? 0) + 1
  }
  try {
    let path = ''
    let stat
    for (const part of root.slice(1).split('/')) {
      path += '/' + part
      stat = inspect(path, true)
      if (!stat) return { ...info, unavailable: '目录缺失' }
    }
    const key = stat.dev + '/' + stat.ino
    if (seen.has(key)) return { ...info, unavailable: '重复目录' }
    seen.add(key)
    const docs = join(root, '.docs-harness')
    if (!inspect(docs, true)) return { ...info, logging: '无配置' }
    info.logging = config(join(docs, 'config.json'))
    const usage = join(docs, 'usage')
    if (!inspect(usage, true)) return info
    if (fs.realpathSync.native(usage) !== usage) return { ...info, unavailable: '路径异常' }
    const decoder = new TextDecoder('utf8', { fatal: true })
    for (const file of fs.readdirSync(usage).sort()) {
      if (!/^\d{4}-(0[1-9]|1[012])\.jsonl$/.test(file)) continue
      try {
        const ok = read(join(usage, file), (fd, size) => lines(fd, size, raw => {
          if (!raw) return issue('截断或超长')
          let row
          try {
            row = JSON.parse(decoder.decode(raw))
          } catch {
            return issue('坏行')
          }
          if (row?.v !== 'docs-harness/usage-event/v1' || row.event !== 'cmd.invoke')
            return issue('非支持事件')
          if (!accept(row)) issue('无效字段')
        }))
        if (ok) info.shards++
        else issue('分片消失')
      } catch (error) {
        issue(reason(error))
      }
    }
  } catch (error) {
    info.unavailable = reason(error)
  }
  return info
}
