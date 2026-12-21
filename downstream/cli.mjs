import { parseArgs } from 'node:util'
import { location, registry, status } from './registry.mjs'

const usage = `node downstream/cli.mjs 或 npm run --silent downstream -- 后接
  add NAME --path ABS [--group GROUP]
  update NAME [--path ABS] [--group GROUP | --ungroup]
  list [--group GROUP]
  status [NAME] [--group GROUP]
  remove NAME   仅解除登记
清单位于 $HOME/.agent-fast-downstreams/projects.json，默认空，仅手动维护。
所有命令支持 --json。`

function parse(args) {
  const { values, positionals, tokens } = parseArgs({
    args, allowPositionals: true, tokens: true,
    options: {
      path: { type: 'string' }, group: { type: 'string' },
      ungroup: { type: 'boolean' }, json: { type: 'boolean' }
    }
  })
  const [action, name] = positionals
  const allowed = {
    add: ['path', 'group'], update: ['path', 'group', 'ungroup'],
    list: ['group'], status: ['group'], remove: []
  }
  const { path, group, ungroup } = values
  if (!Object.hasOwn(allowed, action) || positionals.length > 2 ||
      tokens.filter(t => t.kind === 'option').length !== Object.keys(values).length ||
      Object.keys(values).some(key => key !== 'json' && !allowed[action].includes(key)) ||
      (action === 'list' ? name !== undefined : action !== 'status' && !name) ||
      (action === 'add' && !path) || (action === 'update' && !path && !group && !ungroup) ||
      (group !== undefined && (ungroup || !group.trim() || group.trim() !== group))) {
    throw new Error(usage)
  }
  return { action, name, path, group: ungroup ? null : group, json: values.json }
}

function run(args) {
  if (!args.length || (args.length === 1 && args[0] === '--help')) return console.log(usage)
  const options = parse(args)
  const file = location()
  const { action, group, name } = options
  let projects = registry(file, options)
  if (action === 'list' || action === 'status') {
    projects = projects.filter(item => (group === undefined || item.group === group) &&
      (name === undefined || item.name === name))
    if (name !== undefined && !projects.length) throw new Error('未找到匹配的登记')
    if (action === 'status') projects = projects.map(item => ({ ...item, ...status(item) }))
  }
  if (options.json) return console.log(JSON.stringify({ file, action, projects }))
  console.log('清单', file, '（手动维护，运行 node downstream/cli.mjs --help 查看命令）')
  console.log(action === 'remove' ? '已解除登记，项目未改动' : action, projects.length)
  for (const item of projects) console.log(JSON.stringify(item))
}

try {
  run(process.argv.slice(2))
} catch (error) {
  console.error(error instanceof SyntaxError ? '清单 JSON 损坏，未写入' : error.message)
  process.exitCode = 1
}
