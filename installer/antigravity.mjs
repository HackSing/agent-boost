import { lstat } from 'node:fs/promises'
import { join } from 'node:path'
import { createHash } from 'node:crypto'

const root = '.gemini/config/'
export const workflow = root + 'rules/docs-harness-workflow.md'
export const configs = [root + 'config.json', root + 'plugins/config.json']
export const plugin = root + 'plugins/agent-fast/'
const old = root + 'plugins/agy-fast/'
const local = 'rules/AGENTS.local.md'
export const legacyRule = old + local
export const probes = [old + 'plugin.json', old + local, root + 'mcp_config.json']
export const switchNotice = 'Target configuration enables agent-fast and disables any detected agy-fast. Legacy plugin files stay in place.'
export const verifyProvider = 'Restart Antigravity. Verify agy plugin list, exactly one Fast MCP tool set and one Fast SessionStart. External plugin state was not queried or changed.'
export const generatedRule = 'Original Docs Harness template retained in agy-fast. Use the docs module for workflow rules.'
export const copiedRule = 'Review the copied AGENTS.local.md for legacy tool names before starting Antigravity.'
export const providerHints = {
  workflow_conflict: 'Back up .gemini/config/rules/docs-harness-workflow.md and reconcile custom content before installing Docs.',
  audit_failed: 'Check the trusted local Fast build and remove unexpected files or links from the agent-fast plugin after backup. Restore reviewed plugin contents before retrying.',
  legacy_active: 'agy-fast may be enabled. Preview install --host antigravity --module fast --replace-agy-fast or disable it in the host first.',
  ambiguous_plugins: 'Check .gemini/config/{config.json,plugins/config.json} for duplicate keys, mixed layouts or conflicting enabled booleans. Verify agy plugin list before retrying.',
  duplicate_provider: 'Back up and resolve standalone Fast MCP or SessionStart registrations in .gemini/config before installing.',
  local_rules_conflict: 'Back up both plugins’ rules/AGENTS.local.md files. Resolve differing rules manually before retrying.',
  plugin_conflict: 'Check .gemini/config/plugins/agent-fast for modified or unmanaged files. Back them up and resolve with the original installer before retrying.'
}
export class ProviderError extends Error {}
function fail(code) { throw new ProviderError(code) }

// Exact Docs Harness seeds, with and without the ownership comment (fa43577).
const seeds = new Set([
  '0bc707b8a1773939678909b1f5fca32a5bb33629af50605f0f7041c49b6634ac',
  '734118afceec5a7b4e22ddfde6f1f604b193b8b6f854d95826ebdee1a48e4c52'
])
const names = ['agy-fast', 'agent-fast']
const record = value => value && typeof value === 'object' && !Array.isArray(value)

async function settings(ctx, file) {
  const doc = await ctx.json(file)
  const flat = names.some(name => Object.hasOwn(doc, name))
  if (flat && 'plugins' in doc) fail('ambiguous_plugins')
  const entries = flat || (file === configs[1] && !('plugins' in doc)) ? doc
    : ('plugins' in doc ? doc.plugins : (doc.plugins = {}))
  if (!record(entries)) fail('ambiguous_plugins')
  for (const name of names) {
    const item = entries[name]
    if (name in entries && (!record(item) || ('enabled' in item && typeof item.enabled !== 'boolean')))
      fail('ambiguous_plugins')
  }
  return { doc, entries, file }
}

export function checkRegistrations(doc) {
  if ('mcpServers' in doc && (!record(doc.mcpServers) ||
      ['fast', ...names].some(key => key in doc.mcpServers) ||
      /(?:agy|agent)-fast/i.test(JSON.stringify(doc.mcpServers)))) fail('duplicate_provider')
  for (const [key,item] of [['',doc], ...Object.entries(doc)]) {
    if (item?.SessionStart && /(?:agy|agent)-fast|hook-bridge\.mjs/i.test(key + JSON.stringify(item.SessionStart)))
      fail('duplicate_provider')
  }
}

export async function planProvider(ctx) {
  const { get, text, json, writeJson, asset, warnings, guards, replaceAgyFast } = ctx
  let sources
  try {
    sources = await Promise.all(configs.map(file => settings(ctx, file)))
    const hooks = await json(root + 'hooks.json')
    const mcp = await json(root + 'mcp_config.json')
    for (const doc of [hooks, mcp, ...sources.map(s => s.doc)]) checkRegistrations(doc)
  } catch (error) {
    if (error instanceof ProviderError || error.cause) throw error
    fail('ambiguous_plugins')
  }
  const states = names.map(name => {
    const values = sources.filter(s => name in s.entries).map(s => s.entries[name].enabled ?? true)
    if (new Set(values).size > 1) fail('ambiguous_plugins')
    return values[0]
  })
  // Probe through the safe reader first, including the parent directories.
  const manifest = await get(old + 'plugin.json')
  const directory = await lstat(join(ctx.home, old)).catch(error => {
    if (error.code !== 'ENOENT') throw error
    return null
  })
  const legacy = states[0] ?? Boolean(directory || manifest || await get(legacyRule))
  if (!replaceAgyFast) {
    if (legacy) fail('legacy_active')
    if (states[1] === false) warnings.push('agent-fast remains disabled.')
    warnings.push('Plugin activation is manual. Check for legacy agy-fast before enabling agent-fast.')
    return
  }

  // Always pin the canonical host config, even if only the secondary
  // registry mentioned a provider before the switch.
  const targets = sources.filter((s,index) => index === 0 || names.some(name => name in s.entries))
  for (const { doc, entries, file } of targets) {
    if (legacy || states[0] !== undefined) (entries['agy-fast'] ??= {}).enabled = false
    entries['agent-fast'] = { ...entries['agent-fast'], enabled: true }
    await writeJson(file, doc)
  }
  guards.push(...configs, plugin + local, legacyRule)
  warnings.push(switchNotice, verifyProvider)
  if (await get(legacyRule) === null) return
  let rule
  try { rule = await text(legacyRule) } catch { fail('local_rules_conflict') }
  if (seeds.has(createHash('sha256').update(rule.replaceAll('\r\n', '\n')).digest('hex'))) {
    warnings.push(generatedRule)
    return
  }
  const dest = await get(plugin + local)
  if (dest && !dest.equals(Buffer.from(rule))) fail('local_rules_conflict')
  await asset(plugin + local, rule)
  warnings.push(copiedRule)
}
