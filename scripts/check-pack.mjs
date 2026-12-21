import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));
const read = file => JSON.parse(readFileSync(file, "utf8"));
const npm = process.env.npm_execpath;
assert.equal(read(join(root, "package.json")).private, true);
const names = process.argv.slice(2);
for (const name of names.length ? names : ["agent-fast", "docs-harness"]) {
  assert(["agent-fast", "docs-harness"].includes(name));
  const source = join(root, "packages", name);
  const cwd = mkdtempSync(join(tmpdir(), name + "-pack-"));
  const env = { ...process.env, HOME: cwd, npm_config_offline: "true", npm_config_update_notifier: "false" };
  delete env.DOCS_HARNESS_TS_MODULE_DIR;
  const run = (cmd, args, options) => execFileSync(cmd, args, { encoding: "utf8", cwd, env, ...options });
  try {
    const [pack] = JSON.parse(run(process.execPath,
      [npm, "pack", "--pack-destination", cwd, "--json"], { cwd: source }));
    assert.equal(pack.name, name);
    const files = pack.files.map(f => f.path);
    for (const file of files) {
      assert.doesNotMatch(file, /(?:^|\/)__pycache__(?:\/|$)|\.py[co]$/i,
        `Unexpected Python cache in ${name}: ${file}`);
    }
    run(process.execPath, [npm, "install", "--prefix", cwd, "--offline", "--no-audit",
      "--no-fund", "--ignore-scripts", join(cwd, pack.filename)]);
    const installed = join(cwd, "node_modules", name);
    const pkg = read(join(installed, "package.json"));
    if (name === "agent-fast") {
      assert.equal(pkg.license, "MIT");
      for (const file of ["LICENSE", "NOTICE", "dist/hook-bridge.mjs", "dist/dsh-plugin.mjs", "dist/agent-fast-daily.mjs", "dist/fast_stats.py"]) {
        assert(files.includes(file), file);
      }
      for (const file of files) {
        assert.match(file, /^(?:dist\/[^/]+\.mjs|dist\/fast_stats\.py|templates\/.+|README(?:\.zh-CN)?\.md|CHANGELOG\.md|package\.json|LICENSE|NOTICE)$/);
      }
      assert.equal(run(join(cwd, "node_modules/.bin/agent-fast"), ["--version"]).trim(), pkg.version);
      process.stdout.write(run(process.execPath,
        ["--test", "--test-name-pattern=MCP entry points", "test/runtime.test.mjs"],
        { cwd: source, env: { ...env, AGENT_FAST_TEST_INSTALL: cwd } }));
    } else {
      assert.equal(pkg.private, true);
      for (const file of files) {
        assert(!file.startsWith("dsh-plugin/") && (file === "package.json" ||
          pkg.files.some(entry => file === entry || (entry.endsWith("/") && file.startsWith(entry)))), file);
      }
      const cli = join(installed, "scripts/harness.py");
      const check = (...args) => JSON.parse(run("python3", [cli, ...args, "--json"]));
      assert.equal(check("self-test", "--target", installed).status, "passed");
      assert.equal(check("release", "sync", "--target", installed, "--strict").status, "consistent");
      mkdirSync(join(cwd, "sample"));
      check("project", "init", "--host", "skip", "--target", "sample", "--apply");
      run("python3", ["sample/scripts/harness.py", "assets-check", "--target", "sample", "--strict"]);
    }
    console.log(pack.id, files.length, "files, isolated install passed");
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
}
