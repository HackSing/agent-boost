import { configs, legacyRule, probes } from './antigravity.mjs'
import fs from 'node:fs'
import path from 'node:path'
import net from 'node:net'
import { createHash, createHmac, randomBytes, randomUUID } from 'node:crypto'

const root = '.agent-fast-installer'
const common = {
  codex: ['.codex/hooks.json', '.codex/config.toml', '.codex/AGENTS.md'],
  claude: ['.claude.json', '.claude/settings.json', '.claude/CLAUDE.md'],
  dsh: ['.dsh/cordis.patch.yml', '.dsh/AGENTS.md', '.dsh/hooks.json'],
  antigravity: [...configs, '.gemini/config/hooks.json'],
  qoder: ['.qoder/settings.json', '.qoder-cn/settings.json'],
  zcode: ['.zcode/cli/config.json'],
  pi: []
}
const dedicated = {
  pi: ['.pi/agent/extensions/agent-fast-snapshot.ts', '.pi/agent/skills/agent-fast/SKILL.md',
    '.local/bin/agent-fast', '.local/bin/agent-fast.cmd'],
  dsh: ['.dsh/agent-fast/dsh-plugin.mjs', '.dsh/docs-harness/stop-hook-plugin.mjs'],
  antigravity: [
    ...['plugin.json','hooks.json','mcp_config.json','rules/AGENTS.md','rules/AGENTS.local.md','dist/mcp-server.mjs',
      'dist/hook-bridge.mjs'].map(p => '.gemini/config/plugins/agent-fast/' + p),
    ...['antigravity-subagents','output-rules','windows-gui-launch','plain-language','workflow']
      .map(p => '.gemini/config/rules/docs-harness-' + p + '.md')
  ]
}
const sharedScripts = [
  '.docs-harness/hooks/plan_root_cause_hook.py',
  '.docs-harness/hooks/plan_delivery_gate.py',
]
const contextScript = '.docs-harness/hooks/context_budget_hook.py'
const scripts = [...sharedScripts, contextScript]
export const hosts = Object.keys(common)
export function supports(host, module) {
  if (!hosts.includes(host)) return false
  if (host === 'pi') return module === 'fast'
  if (host === 'qoder' || host === 'zcode') return module === 'docs'
  return ['fast','docs','both'].includes(module)
}
const allowed = new Set([...Object.values(common).flat(), ...Object.values(dedicated).flat(), ...scripts])

export const knownPath = p => allowed.has(p) || p === legacyRule

export function check(ok, message = 'invalid transaction') {
  if (!ok) throw new Error(message, { cause: check })
}

export function shared(host, module, p) {
  if (common[host].includes(p)) {
    if (host === 'antigravity') check(configs.includes(p) === (module === 'fast'), 'unsafe plan path')
    return true
  }
  check((dedicated[host]?.includes(p) && (p.includes('docs-harness') ? 'docs' : 'fast') === module)
    || (module === 'docs' && ((sharedScripts.includes(p) && host !== 'pi') || (p === contextScript && host === 'antigravity'))), 'unsafe plan path')
  return false
}

export function digest(bytes) {
  return createHash('sha256').update(bytes).digest('hex')
}

// Kernel lifetime lock, including SIGKILL. Port collisions fail closed.
export async function lock(home) {
  const stat = fs.lstatSync(home, { bigint: true })
  check(stat.isDirectory() && stat.uid === BigInt(process.getuid()), 'unsafe home')
  const port = 20000 + parseInt(digest(String(stat.dev) + '/' + stat.ino).slice(0,8),16) % 40000
  const server = net.createServer(socket => socket.destroy())
  await new Promise((resolve, reject) => {
    server.once('error', () => reject(new Error('home lock unavailable', { cause: check })))
    server.listen({ port, host: '127.0.0.1', exclusive: true }, resolve)
  })
  return () => server.close()
}

export function storage(home) {
  const keyPath = root + '/key'
  const manifest = root + '/manifest.json'
  function inspect(p, create = false) {
    check(allowed.has(p) || probes.includes(p) || p === keyPath || p === manifest, 'unsafe path')
    let name = home
    const parts = p.split('/')
    for (const dir of ['', ...parts.slice(0,-1)]) {
      name = path.join(name, dir)
      let st = fs.lstatSync(name, { throwIfNoEntry: false })
      if (!st && create && dir) {
        fs.mkdirSync(name, { mode: 0o700 })
        st = fs.lstatSync(name)
      }
      if (!st && dir) return null
      check(st?.isDirectory() && st.uid === process.getuid() &&
        (dir !== root || (st.mode & 0o777) === 0o700), 'unsafe directory')
    }
    const file = path.join(name, parts.at(-1))
    const st = fs.lstatSync(file, { throwIfNoEntry: false })
    if (!st) return null
    check(st.isFile() && st.nlink === 1 && st.uid === process.getuid() &&
      !(st.mode & 0o7000) && (!p.startsWith(root + '/') || (st.mode & 0o777) === 0o600), 'unsafe file')
    return st
  }

  function read(p) {
    const st = inspect(p)
    if (!st) return null
    const fd = fs.openSync(path.join(home,p), fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW)
    try {
      const actual = fs.fstatSync(fd)
      check(actual.ino === st.ino && actual.dev === st.dev && actual.nlink === 1, 'file replaced')
      return { data: fs.readFileSync(fd).toString('base64'), mode: st.mode & 0o777 }
    } finally { fs.closeSync(fd) }
  }

  function verify(p, expected) {
    check(equal(read(p), expected), 'conflict at ' + p)
  }

  function replace(p, before, after) {
    check(!probes.includes(p), 'unsafe plan path')
    verify(p,before)
    const file = path.join(home,p)
    if (!after) return fs.unlinkSync(file)
    inspect(p,true)
    const tmp = path.join(path.dirname(file), '.installer-' + randomUUID())
    const fd = fs.openSync(tmp,'wx',0o600)
    let renamed = false
    try {
      try {
        fs.writeFileSync(fd, bytes(after))
        fs.fchmodSync(fd,after.mode)
        fs.fsyncSync(fd)
      } finally { fs.closeSync(fd) }
      verify(p,before)
      fs.renameSync(tmp,file)
      renamed = true
    } finally {
      if (!renamed) fs.unlinkSync(tmp)
    }
  }

  let key = read(keyPath)
  let prior = read(manifest)
  const sign = payload => createHmac('sha256', bytes(key)).update(home).update(payload).digest('hex')
  let state = { active: [], base: {}, live: {}, history: [] }
  if (prior) {
    const { payload, mac } = JSON.parse(bytes(prior))
    check(key && mac === sign(payload), 'manifest integrity failure')
    state = JSON.parse(payload)
  }
  function save(next) {
    if (!key) {
      key = { data: randomBytes(32).toString('base64'), mode: 0o600 }
      replace(keyPath,null,key)
    }
    verify(keyPath,key)
    const payload = JSON.stringify(next)
    const image = { data: Buffer.from(JSON.stringify({ payload, mac: sign(payload) })).toString('base64'), mode: 0o600 }
    replace(manifest,prior,image)
    prior = image
  }
  return { state, read, verify, replace, save }
}

export const bytes = image => image ? Buffer.from(image.data,'base64') : null
export const equal = (a,b) => a?.mode === b?.mode && a?.data === b?.data
