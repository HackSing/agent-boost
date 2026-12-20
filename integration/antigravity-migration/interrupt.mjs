// Terminate after an actual atomic host write, before the CLI can commit.
import fs from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
const rename = fs.renameSync
fs.renameSync = function (from, to) {
  rename(from, to)
  if (to === process.env.INTERRUPT_AT) process.exit(86)
}
syncBuiltinESMExports()
