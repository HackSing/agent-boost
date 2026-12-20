import { auditSnapshot, checkBuild, checkTree, required } from './plugin-snapshot.mjs'
import { isPreviousRouting } from './antigravity-audit.mjs'
import { configs, workflow, plugin, legacyRule, probes, ProviderError, verifyProvider } from './antigravity.mjs'
import path from 'node:path'
import fs from 'node:fs'
import { randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { bytes, check, digest, equal, lock, shared, storage, supports } from './transaction-storage.mjs'

const modules = ['fast', 'docs']
export const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
const fastPlugin = o => o.host === 'antigravity' && o.module === 'fast'
const pluginPath = p => p === legacyRule || configs.includes(p) || p.startsWith(plugin)
const match = (a,b) => a.host === b.host && a.module === b.module
const kind = (before,after) => !before ? 'create' : !after ? 'delete' : 'update'

function recover(db, state, completed = null) {
  const { entries, started } = state.pending
  const undo = []
  for (const [i,entry] of entries.entries()) {
    const { path, before, after } = entry
    if (completed !== null && i >= completed) continue
    const current = db.read(path)
    if (equal(current,before)) continue
    check(i < started && equal(current,after), 'recovery conflict at ' + path)
    undo.push(entry)
  }
  for (const e of undo.reverse()) db.replace(e.path,e.after,e.before)
  const { pending, ...clean } = state
  db.save(clean)
  return clean
}

function commit(db, state, next, entries, verifySnapshot) {
  const pending = { entries, started: 0 }
  const journal = { ...state, pending }
  for (const e of entries) db.verify(e.path,e.before)
  db.save(journal)
  let completed = 0
  try {
    for (const e of entries) {
      pending.started++
      db.save(journal)
      db.replace(e.path,e.before,e.after)
      completed++
    }
    for (const e of entries) db.verify(e.path,e.after)
    verifySnapshot()
    db.save(next)
  } catch (error) {
    recover(db,journal,completed)
    throw error
  }
}

async function run(options, planInstall, result) {
  const { home, action, host, module, apply, id } = options
  const db = storage(home)
  let state = db.state
  if (state.pending) {
    check(apply && action !== 'doctor', 'interrupted transaction requires recovery with --apply')
    state = recover(db,state)
    result.recovered = true
  }
  const { base, live, history, active } = state
  for (const p of Object.keys(live)) db.verify(p,live[p])
  if (action === 'doctor') {
    result.managed = active.filter(o => o.host === host && (module === 'both' || module === o.module))
      .map(o => o.module)
    return
  }
  // An older installer could record only the switch settings and leave a
  // standalone plugin behind on removal. Never replay that partial ownership.
  const ownsPlugin = snapshot => required.every(name => snapshot[plugin + name])
  const observed = { ...live }
  const observe = p => {
    if (!Object.hasOwn(observed,p)) observed[p] = db.read(p)
    return observed[p]
  }
  const warnings = new Set()
  async function replay(owners, initial, snapshot) {
    const images = { ...initial }
    const touched = new Set()
    for (const owner of owners) {
      const { host, module } = owner
      // Fast owns only its own plugin files and provider settings. Replay
      // authenticated images even when the checkout has a newer bundle.
      if (snapshot && fastPlugin(owner)) {
        for (const p of Object.keys(snapshot).filter(pluginPath)) {
          if (p !== legacyRule) shared(host,module,p)
          images[p] = snapshot[p]
          touched.add(p)
        }
        if (owner.replaceAgyFast) warnings.add(verifyProvider)
        continue
      }
      const get = p => {
        if (!fastPlugin(owner) || !(probes.includes(p) || p === '.gemini/config/hooks.json')) shared(host,module,p)
        return Object.hasOwn(images,p) ? images[p] : observe(p)
      }
      let plan
      try {
        plan = await planInstall({ action: 'install', home, host, module, apply: false,
          // Older Docs transactions have no workflow file. Replay only
          // the rules they actually owned, including during upgrade undo.
          skipWorkflow: Boolean(snapshot && !Object.hasOwn(snapshot,workflow)),
          replaceAgyFast: owner.replaceAgyFast, readFile: async p => bytes(get(p)) })
      } catch (error) {
        if (error instanceof ProviderError) check(false, error.message)
        if (error?.cause === check) throw error
        if (error?.code === 'ENOENT' || error?.message?.startsWith('Missing configuration helpers'))
          check(false, 'missing runtime')
        check(false, 'configuration conflict')
      }
      for (const warning of plan.warnings ?? []) if (typeof warning === 'string') warnings.add(warning)
      const seen = new Set()
      for (const c of plan.changes) {
        const p = c.path
        const merge = shared(host,module,p)
        check(c.module === module && !seen.has(p), 'invalid plan ownership')
        seen.add(p)
        const old = get(p)
        check(isDeepStrictEqual(bytes(old),c.before), 'stale plan at ' + p)
        check(Buffer.isBuffer(c.after) || c.after === null, 'invalid plan bytes')
        const mode = old?.mode ?? c.mode ?? 0o600
        check(Number.isInteger(mode) && mode >= 0 && mode <= 0o777 && (mode & 0o400), 'invalid mode')
        const image = c.after === null ? null : { data: c.after.toString('base64'), mode }
        if (equal(old,image)) continue
        // Markers may be owned by a standalone installation. A new
        // transaction may append its own block but cannot replace theirs.
        if (p.endsWith('.md') && bytes(old)?.includes('<!-- agent-fast:'))
          check(false, 'unmanaged file at ' + p)
        const previousRule = owner.replaceAgyFast && p === plugin + 'rules/AGENTS.md' &&
          old && isPreviousRouting(digest(bytes(old)))
        check(merge ? image !== null : !old || previousRule, 'unmanaged file at ' + p)
        images[p] = image
        touched.add(p)
      }
      // Preserve even an unchanged setting or an absent second config.
      // Guards are compared on removal but never take over unrelated files.
      for (const p of plan.guards ?? []) {
        check(fastPlugin(owner) && pluginPath(p), 'unsafe guard')
        images[p] = get(p)
        touched.add(p)
      }
    }
    return { images, touched }
  }

  const selected = (module === 'both' ? modules : [module]).map(module => ({ host,module }))
  const installingPlugin = action === 'install' && selected.some(fastPlugin)
  if (installingPlugin) checkBuild()
  const tx = randomUUID()
  let owners = active.map(o => ({ ...o }))
  let upgraded = false
  let images, touched
  if (action === 'install') {
    images = { ...live }
    touched = new Set(Object.keys(live))
    for (const owner of selected) {
      const existing = owners.find(o => match(o,owner))
      if (existing && fastPlugin(owner)) check(ownsPlugin(live), 'plugin_conflict')
      const migrate = fastPlugin(owner) && options.replaceAgyFast
      if (migrate) owner.replaceAgyFast = true
      const initial = { ...images }
      if (existing && migrate) {
        for (const p of Object.keys(base).filter(pluginPath)) initial[p] = base[p]
      }
      const plan = await replay([owner], initial)
      // Equal bytes produce no planner change. All six assets must still
      // belong to the transaction, including on a no-op reinstall.
      if (fastPlugin(owner)) check(ownsPlugin(plan.images), 'plugin_conflict')
      if (existing && migrate) {
        // Rebuild from the saved pre-install state, never from edited files.
        for (const p of Object.keys(base).filter(pluginPath))
          check(plan.touched.has(p), 'installed plan changed')
        if (!existing.replaceAgyFast || !isDeepStrictEqual(images,plan.images)) {
          existing.revision = tx
          existing.replaceAgyFast = true
          upgraded = true
        }
      } else if (existing && host === 'antigravity' && owner.module === 'docs' &&
          plan.touched.size === 1 && plan.touched.has(workflow)) {
        existing.revision = tx
        upgraded = true
      } else {
        check(!plan.touched.size || !existing, 'existing installation changed, uninstall before upgrading')
        if (plan.touched.size) owners.push({ ...owner, id: tx })
      }
      images = plan.images
      for (const p of plan.touched) touched.add(p)
    }
  } else {
    let restoring
    if (action === 'rollback') {
      const record = history.find(r => r.id === id)
      check(record, 'unknown transaction')
      if (history.some(r => r.undo === id)) return
      if (record.action === 'install') {
        owners = active.filter(o => o.id !== id)
      } else {
        check(isDeepStrictEqual(active,record.after), 'later ownership changes prevent rollback')
        restoring = record
        owners = record.before
      }
    } else {
      owners = active.filter(o => !selected.some(s => match(o,s)))
    }
    if (isDeepStrictEqual(owners,active)) return
    if (active.some(o => fastPlugin(o) && !owners.some(a => isDeepStrictEqual(o,a))))
      check(ownsPlugin(live), 'plugin_conflict')
    // Reconstruct from original bytes only if the current planner still
    // reproduces the installed configuration exactly.
    if (owners.length) {
      const current = await replay(active,base,live)
      check(isDeepStrictEqual(current.images,live), 'installed plan changed')
    }
    const remaining = await replay(owners,base,restoring?.previous ?? live)
    images = remaining.images
    touched = remaining.touched
    if (restoring) {
      for (const [p,image] of Object.entries(restoring.previous)) {
        check(equal(image,images[p]), 'rollback plan changed at ' + p)
      }
    }
    for (const p of touched) {
      if (!Object.hasOwn(base,p)) {
        check(restoring && equal(restoring.previous[p],images[p]), 'cannot safely replay ' + p)
        check(equal(restoring.original[p],observe(p)), 'conflict at ' + p)
      }
    }
  }
  const restoringPlugin = action === 'rollback' && owners.some(o => fastPlugin(o) &&
    !active.some(a => isDeepStrictEqual(o,a)))
  if (restoringPlugin) check(ownsPlugin(images), 'plugin_conflict')
  if (installingPlugin || restoringPlugin) {
    await auditSnapshot(home, p => bytes(Object.hasOwn(images,p) ? images[p] : observe(p)), restoringPlugin)
  }
  for (const [p,image] of Object.entries(observed)) db.verify(p,image)
  const entries = []
  const next = { active: owners, base: {}, live: {}, history: [...history] }
  for (const [p,after] of Object.entries(images)) {
    const before = observe(p)
    check(p !== legacyRule || equal(before,after), 'conflict at ' + p)
    if (!equal(before,after)) entries.push({ path:p, before,after })
    if (touched.has(p)) {
      next.live[p] = after
      next.base[p] = Object.hasOwn(base,p) ? base[p] : before
    }
  }
  if (active.some(o => o.replaceAgyFast) && !owners.some(o => o.replaceAgyFast)) warnings.add(verifyProvider)
  result.changes = entries.map(e => ({ path:e.path, type:kind(e.before,e.after) }))
  if (options.replaceAgyFast) warnings.delete('Optional agy-fast download and plugin management skipped.')
  result.warnings = [...warnings]
  if (!apply || (!entries.length && isDeepStrictEqual(active,owners))) return
  next.history.push({ id:tx, action: upgraded ? 'upgrade' : action, undo:action === 'rollback' ? id : undefined,
    before:active, after:owners, original:base, previous:live })
  commit(db,state,next,entries, () => {
    if (installingPlugin || restoringPlugin) {
      checkTree(home)
      for (const [p,image] of Object.entries(observed))
        db.verify(p,Object.hasOwn(images,p) ? images[p] : image)
    }
  })
  result.id = tx
  result.applied = true
}

export async function execute(options, planInstall) {
  const { action, host, module, home, id, replaceAgyFast = false, apply = false } = options
  const result = { ok:false, action:['install','uninstall','doctor','rollback'].includes(action) ? action : null, applied:false, changes:[] }
  let release
  try {
    check(result.action && typeof apply === 'boolean', 'invalid options')
    check(typeof replaceAgyFast === 'boolean' && (!replaceAgyFast ||
      (action === 'install' && host === 'antigravity' && ['fast','both'].includes(module))), 'invalid options')
    check(action === 'rollback' ? typeof id === 'string' && uuid.test(id)
      : supports(host, module), 'invalid target')
    check(typeof home === 'string' && path.isAbsolute(home) && !home.split(path.sep).includes('..')
      && fs.lstatSync(path.resolve(home)).isDirectory(), 'unsafe home')
    const canonical = fs.realpathSync(home)
    check(canonical !== path.parse(canonical).root, 'unsafe home')
    release = await lock(canonical)
    await run({ action,host,module,home:canonical,id,apply,replaceAgyFast }, planInstall,result)
    result.ok = true
  } catch (e) {
    result.error = e?.cause === check ? e.message : 'transaction failed'
  } finally { release?.() }
  return result
}
