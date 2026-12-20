// Preload only in Codex test subprocesses. Discovery probes absolute system
// paths even with an empty PATH. Leave the .mjs test executables discoverable.
const fs = require("node:fs/promises");
const path = require("node:path");
const access = fs.access;
fs.access = async function (file, ...args) {
  if (typeof file === "string" && /^codex(?:\.exe|\.cmd|\.bat|\.com)?$/i.test(path.basename(file))) {
    throw Object.assign(new Error("Codex unavailable in test"), { code: "ENOENT" });
  }
  return access(file, ...args);
};
