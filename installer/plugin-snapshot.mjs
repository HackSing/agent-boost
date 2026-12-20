import { lstatSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { plugin, checkRegistrations, ProviderError } from './antigravity.mjs'
import { auditAgentFastPlugin } from './antigravity-audit.mjs'
import { check } from './transaction-storage.mjs'

const distDir = fileURLToPath(new URL('../packages/agent-fast/dist', import.meta.url))
const runtime = ['mcp-server.mjs', 'hook-bridge.mjs']
export const required = ['plugin.json', 'hooks.json', 'mcp_config.json', 'rules/AGENTS.md',
  ...runtime.map(name => 'dist/' + name)]
const personal = 'rules/AGENTS.local.md'

// Before importing planning code or reading a runtime, reject linked build
// output. The checkout and its parents must be trusted independently.
export function checkBuild() {
  for (const name of ['', 'planning', 'planning/index.mjs', ...runtime]) {
    const info = lstatSync(join(distDir,name), { throwIfNoEntry:false })
    check(info, 'missing runtime')
    check(name.endsWith('.mjs') ? info.isFile() && info.nlink === 1 : info.isDirectory(), 'audit_failed')
  }
}

// Inspect only fixed directories. Never traverse a path supplied by a plugin.
export function checkTree(home) {
  let dir = home
  for (const part of plugin.split('/').filter(Boolean)) {
    dir = join(dir,part)
    const info = lstatSync(dir,{ throwIfNoEntry:false })
    if (!info) return
    check(info.isDirectory(), 'unsafe directory')
  }
  for (const prefix of ['', 'rules/', 'dist/']) {
    const folder = join(dir,prefix)
    const info = lstatSync(folder,{ throwIfNoEntry:false })
    if (!info) continue
    check(info.isDirectory(), 'unsafe directory')
    for (const name of readdirSync(folder)) {
      const entry = prefix + name
      const stat = lstatSync(join(folder,name))
      if (entry === 'dist' || entry === 'rules') check(stat.isDirectory(), 'unsafe directory')
      else check((required.includes(entry) || entry === personal) &&
        stat.isFile() && stat.nlink === 1, 'audit_failed')
    }
  }
}

export async function auditSnapshot(home, read, restorePrevious) {
  checkTree(home)
  // Rollback may reinstall a saved plugin after new global registrations.
  const { parseJson } = await import('./planner.mjs')
  for (const file of ['.gemini/config/hooks.json', '.gemini/config/mcp_config.json']) {
    const data = read(file)
    if (!data) continue
    try {
      check(Buffer.from(data.toString()).equals(data), 'ambiguous_plugins')
      checkRegistrations(parseJson(data.toString(),file))
    } catch (error) {
      check(false, error instanceof ProviderError ? error.message : 'ambiguous_plugins')
    }
  }
  // Personal instructions are user data. Validate separately without
  // widening the six-file executable package allowlist.
  const rule = read(plugin + personal)
  if (rule) check(!rule.includes(0) && Buffer.from(rule.toString()).equals(rule), 'local_rules_conflict')
  const files = new Map(required.map(name => [name,read(plugin + name)]))
  check((await auditAgentFastPlugin({ files,distDir,restorePrevious })).ok === true, 'audit_failed')
  checkTree(home)
}
