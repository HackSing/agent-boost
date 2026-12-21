import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const pkgRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const cliBin = path.join(pkgRoot, "dist", "agent-fast.mjs");

test(
  "Windows measure.ts ledger is default-off, opt-in numeric-only, pause/clear safe",
  { skip: process.platform !== "win32" },
  async (t) => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "af-win-stats-"));
    t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
    const localAppData = path.join(tmp, "localappdata");
    const env = { ...process.env, LOCALAPPDATA: localAppData };

    // 1. Default off: CLI reports disabled and writes nothing
    const offRes = spawnSync(process.execPath, [cliBin, "stats", "today", "--json"], {
      env,
      encoding: "utf8",
    });
    assert.equal(offRes.status, 0, offRes.stderr);
    const offData = JSON.parse(offRes.stdout);
    assert.equal(offData.enabled, false);
    assert.equal(offData.events, 0);
    assert.equal(offData.text_delta_bytes, null);
    assert.equal(offData.rpc_delta_bytes, null);
    assert.equal(offData.context, null);
    assert.equal(fs.existsSync(path.join(localAppData, "agent-fast")), false);

    // 2. Enable writes stats-config.json and stats-v1 dir
    const enRes = spawnSync(process.execPath, [cliBin, "stats", "enable"], {
      env,
      encoding: "utf8",
    });
    assert.equal(enRes.status, 0, enRes.stderr);

    // 3. Running measure.ts via CLI tool writes numeric-only event without secrets/paths
    const secretDir = path.join(tmp, "PRIVATE_PATH_TOKEN_999");
    fs.mkdirSync(secretDir, { recursive: true });
    fs.writeFileSync(path.join(secretDir, "a.ts"), "export const x = 1;\n");
    const mcpBin = path.join(pkgRoot, "dist", "mcp-server.mjs");
    const init =
      JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2024-11-05",
          capabilities: {},
          clientInfo: { name: "test", version: "1.0" },
        },
      }) +
      "\n" +
      JSON.stringify({
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: {
          name: "quick_outline",
          arguments: { cwd: secretDir, paths: ["a.ts"] },
        },
      }) +
      "\n";
    const mcpRes = spawnSync(
      process.execPath,
      [mcpBin, "--host", "antigravity", "--tools", "quick_outline"],
      { env, input: init, encoding: "utf8", timeout: 10000 },
    );
    assert.equal(mcpRes.status, 0, mcpRes.stderr);

    // 4. Verify ledger content has anonymous numeric fields and zero secret paths
    const afterRes = spawnSync(process.execPath, [cliBin, "stats", "today", "--json"], {
      env,
      encoding: "utf8",
    });
    assert.equal(afterRes.status, 0, afterRes.stderr);
    const data = JSON.parse(afterRes.stdout);
    assert.equal(data.enabled, true);
    assert.equal(data.events, 1);
    assert.equal(data.byHost.antigravity.events, 1);
    assert.equal(data.byKind.quick_outline.events, 1);
    const shardFull = path.join(data.statsDir, data.shards[0].file);
    const rawShard = fs.readFileSync(shardFull, "utf8");
    assert.doesNotMatch(rawShard, /PRIVATE_PATH_TOKEN_999/);
    assert.doesNotMatch(rawShard, /a\.ts/);

    // 5. Pause keeps shards; clear pauses and removes shards
    assert.equal(
      spawnSync(process.execPath, [cliBin, "stats", "pause"], { env, encoding: "utf8" }).status,
      0,
    );
    const paused = JSON.parse(
      spawnSync(process.execPath, [cliBin, "stats", "status", "--json"], { env, encoding: "utf8" }).stdout,
    );
    assert.equal(paused.enabled, false);
    assert.equal(paused.events, 1);

    assert.equal(
      spawnSync(process.execPath, [cliBin, "stats", "clear"], { env, encoding: "utf8" }).status,
      0,
    );
    const cleared = JSON.parse(
      spawnSync(process.execPath, [cliBin, "stats", "status", "--json"], { env, encoding: "utf8" }).stdout,
    );
    assert.equal(cleared.enabled, false);
    assert.equal(cleared.events, 0);
    assert.equal(cleared.shards.length, 0);
  },
);
