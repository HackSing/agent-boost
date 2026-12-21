import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { promises as fs } from "node:fs";
import path from "node:path";
import { execBinaryAsync } from "../engine/utils/exec-utils.js";
import { getBudgetPolicy, resolveToolsForHost } from "../core/budget.js";
import type {
  AdapterContext,
  DoctorResult,
  HostAdapter,
  HostDetection,
  InstallOptions,
  InstallOutcome,
  InstallPlan,
  ToolName,
  UninstallOutcome,
} from "../types/adapter.js";
import {
  buildRoutingRulesMarkdown,
  investigationRoute,
  findExecutable,
  pathExists,
  readJsonFileSafe,
  readTextFileSafe,
  requireObject,
  writeJsonFileAtomic,
  writeTextFileAtomic,
} from "./fs-helpers.js";

function antigravityPaths(homeDir: string) {
  const configDir = path.join(homeDir, ".gemini", "config");
  const pluginsDir = path.join(configDir, "plugins");
  return {
    configDir,
    configJson: path.join(configDir, "config.json"),
    pluginsDir,
    pluginDir: path.join(pluginsDir, "agent-fast"),
    legacyAgyFastDir: path.join(pluginsDir, "agy-fast"),
  };
}

async function isLegacyAgyFastEnabled(
  configJsonPath: string,
  legacyDir: string,
): Promise<boolean> {
  if (!(await pathExists(legacyDir))) return false;
  const cfg = await readJsonFileSafe<Record<string, unknown>>(configJsonPath);
  const plugins = cfg?.plugins as Record<string, { enabled?: boolean }> | undefined;
  const entry = plugins?.["agy-fast"];
  if (!entry) return true; // Antigravity auto-enables discovered local plugins unless disabled.
  return entry.enabled !== false;
}

function buildAntigravityHookCommand(): string {
  return [
    "node -e",
    `"var f=require('fs'),p=require('path'),o=require('os'),c=require('child_process'),e=process.env,h='';try{h=o.homedir()}catch(x){}for(var d of[e.PLUGIN_ROOT,e.AGY_PLUGIN_ROOT,e.GEMINI_HOME?p.join(e.GEMINI_HOME,'config','plugins','agent-fast'):'',h?p.join(h,'.gemini','config','plugins','agent-fast'):'',p.join('.agents','plugins','agent-fast'),'.']){if(d){var s=p.resolve(d,'dist','hook-bridge.mjs');if(f.existsSync(s)){var r=c.spawnSync(process.execPath,[s,'session-start','--host','antigravity'],{stdio:'inherit'});process.exit(r.status||0);}}}process.stdout.write('{}')"`,
  ].join(" ");
}

export function pluginDocuments(version: string, tools: readonly ToolName[], legacy = false) {
  const pluginJson = {
    name: "agent-fast",
    displayName: "agent-fast",
    version,
    description:
      "Multi-agent latency, token, and worktree accelerator (full native Antigravity plugin with batch search, outlines, atomic edits, concurrent checks, and " +
      (legacy ? "shared worktree snapshots)." : "worktree-scoped snapshots)."),
    license: "MIT",
    keywords: ["performance", "latency", "batch", "mcp", "multi-agent", "orca"],
  };

  const toolsConfig: Record<string, { eager: boolean }> = {};
  for (const tool of tools) {
    toolsConfig[tool] = { eager: true };
  }
  const mcpConfig = {
    mcpServers: {
      fast: {
        command: "node",
        args: [
          "${PLUGIN_ROOT}/dist/mcp-server.mjs",
          "--host",
          "antigravity",
          "--tools",
          tools.join(","),
        ],
        tools: toolsConfig,
      },
    },
  };

  const hooksJson = {
    "agent-fast-snapshot": {
      SessionStart: [
        {
          type: "command",
          command: buildAntigravityHookCommand(),
          timeout: 5,
        },
      ],
    },
  };

  return { pluginJson, mcpConfig, hooksJson };
}

async function pluginSettings(file: string) {
  const config = (await readJsonFileSafe(file)) ?? {};
  const plugins = requireObject(config.plugins === undefined ? {} : config.plugins, file + ": plugins");
  for (const name of ["agent-fast", "agy-fast"]) {
    if (name in plugins) requireObject(plugins[name], file + ": plugins." + name);
  }
  return { config, plugins };
}

const pluginFiles = ["plugin.json", "mcp_config.json", "hooks.json", "rules/AGENTS.md",
  "dist/mcp-server.mjs", "dist/hook-bridge.mjs"];

// Pre-0.1.1 bundles have no ownership record. Recognize exact previous builds
// (c29cb7c and 09aceed), never a shebang/banner that survives local edits.
const legacyBundles: Record<string, string[]> = {
  "mcp-server.mjs": [
    "c93047f379d6e24f4f5d245f2519bb9f16cc7ac75c57efb5cf9a2124d6aedf65",
    "c5996b4c2de414e13aeffe634294bb780f8ad9776479dc653afbefc10214df63",
  ],
  "hook-bridge.mjs": [
    "e9ca0927253ee0495a72615174b5ef8a53f67fd9f83d2ba4ff7f904e1ba2ca43",
    "4178d707e3d30a92893c5d52775b1771d284eeb7901851ad0fac677fb61c895a",
  ],
};

// Exact stock bundles built at 07d638f. Version alone is not ownership.
const stock011: Record<string, string> = {
  "mcp-server.mjs": "0e1c9f01d0a4e28b7ea705f7872fb65a14654d7402945b17f779065e1cefcaf8",
  "hook-bridge.mjs": "4178d707e3d30a92893c5d52775b1771d284eeb7901851ad0fac677fb61c895a",
};

async function validatePlugin(p: ReturnType<typeof antigravityPaths>, distDir: string) {
  const { plugins } = await pluginSettings(p.configJson);
  const conflict = (file: string): never => {
    throw new Error(`${file}: unmanaged or modified agent-fast plugin; refusing to overwrite or remove`);
  };
  for (const dir of [p.pluginDir, path.join(p.pluginDir, "rules"), path.join(p.pluginDir, "dist")]) {
    const stat = await fs.lstat(dir).catch(error => {
      if (error.code !== "ENOENT") throw error;
      return null;
    });
    if (stat && !stat.isDirectory()) conflict(dir);
  }
  const files = pluginFiles.map(name => path.join(p.pluginDir, name));
  const manifest = await readJsonFileSafe(files[0]!);
  if (!manifest) {
    if ("agent-fast" in plugins || await pathExists(p.pluginDir)) conflict(p.pluginDir);
    return;
  }
  if (typeof manifest.version !== "string") conflict(files[0]!);
  const mcp = await readJsonFileSafe(files[1]!);
  const hooks = await readJsonFileSafe(files[2]!);
  const rules = await readTextFileSafe(files[3]!);
  // Before capability-aware routing all profiles shipped the same rules.
  const previousRule = rules !== null && createHash("sha256").update(rules).digest("hex")
    === "2193b72d38ef90cc911aaa200d67bceae1ffd03553c800be9b9be6e04034ac3e";
  const profiles = ["default", "minimal", "readonly", "full"] as const;
  const matches = profiles.some(profile => {
    const tools = resolveToolsForHost("antigravity", profile);
    const expected = pluginDocuments(String(manifest.version), tools, manifest.version === "0.1.0");
    return isDeepStrictEqual(manifest, expected.pluginJson)
      && (!mcp || isDeepStrictEqual(mcp, expected.mcpConfig))
      && (!hooks || isDeepStrictEqual(hooks, expected.hooksJson))
      && (rules === null || previousRule || rules === buildRoutingRulesMarkdown("antigravity", tools) + "\n"
        || rules === buildRoutingRulesMarkdown("antigravity", tools).replace(investigationRoute + "\n", "") + "\n");
  });
  if (!matches) conflict(p.pluginDir);
  for (const file of files.slice(4)) {
    const text = await readTextFileSafe(file);
    if (text === null) continue;
    const name = path.basename(file);
    if (text === await fs.readFile(path.join(distDir, name), "utf8")) continue;
    const digest = createHash("sha256").update(text).digest("hex");
    if (manifest.version === "0.1.1" && stock011[name] === digest) continue;
    if (manifest.version !== "0.1.0" || !legacyBundles[name]?.includes(digest)) conflict(file);
  }
}

export const antigravityAdapter: HostAdapter = {
  id: "antigravity",
  displayName: "Google Antigravity (Desktop / CLI / Orca ACP)",
  deliveryMode: "plugin",
  defaultTools: resolveToolsForHost("antigravity", "default"),
  budget: getBudgetPolicy("antigravity"),

  async detect(ctx: AdapterContext): Promise<HostDetection> {
    const p = antigravityPaths(ctx.homeDir);
    const agyBin = await findExecutable("agy", ctx.env);
    const hasConfigDir = await pathExists(p.configDir);
    const hasApp =
      process.platform === "darwin" && (await pathExists("/Applications/Antigravity.app"));
    const installed = Boolean(agyBin || hasConfigDir || hasApp);
    const configured = await pathExists(path.join(p.pluginDir, "plugin.json"));
    const legacyConflict = await isLegacyAgyFastEnabled(p.configJson, p.legacyAgyFastDir);

    const details: string[] = [];
    if (agyBin) details.push(`agy binary: ${agyBin}`);
    if (configured) details.push(`plugin dir: ${p.pluginDir}`);
    const warnings: string[] = [];
    if (legacyConflict) {
      warnings.push(
        "Legacy 'agy-fast' plugin is enabled in ~/.gemini/config/plugins/agy-fast. Running both agy-fast and agent-fast simultaneously causes duplicate MCP tools and conflicting rules; pass --replace-agy-fast to disable legacy agy-fast cleanly.",
      );
    }

    return {
      installed,
      configured,
      binaryPath: agyBin,
      configPaths: [p.pluginDir, p.configJson],
      details,
      warnings,
    };
  },

  async plan(ctx: AdapterContext, opts: InstallOptions): Promise<InstallPlan> {
    const p = antigravityPaths(ctx.homeDir);
    const tools = resolveToolsForHost("antigravity", opts.profile);
    const legacyConflict = await isLegacyAgyFastEnabled(p.configJson, p.legacyAgyFastDir);
    const actions = [
      `Install full native Antigravity plugin to ${p.pluginDir}`,
      `Copy zero-dependency dist/mcp-server.mjs and dist/hook-bridge.mjs into ${path.join(p.pluginDir, "dist")}`,
      `Configure ${tools.length} eager MCP tools (${tools.join(", ")}) + SessionStart snapshot hook + AGENTS.md routing rules`,
    ];
    const warnings: string[] = [];
    if (legacyConflict) {
      if (opts.replaceAgyFast) {
        actions.push("Disable legacy 'agy-fast' plugin to prevent duplicate MCP schemas/rules");
      } else {
        warnings.push(
          "Legacy 'agy-fast' plugin is still enabled. Re-run with --replace-agy-fast (or run 'agy plugin disable agy-fast') to avoid duplicate tools.",
        );
      }
    }
    return {
      host: "antigravity",
      deliveryMode: "plugin",
      tools,
      actions,
      warnings,
    };
  },

  async install(ctx: AdapterContext, opts: InstallOptions): Promise<InstallOutcome> {
    const p = antigravityPaths(ctx.homeDir);
    const plan = await this.plan(ctx, opts);
    if (opts.dryRun) {
      return {
        host: "antigravity",
        status: "dry-run",
        deliveryMode: "plugin",
        tools: plan.tools,
        changes: plan.actions,
        warnings: plan.warnings,
      };
    }

    const changes: string[] = [];
    const warnings = [...plan.warnings];

    await validatePlugin(p, ctx.distDir);
    const runtime = await Promise.all(pluginFiles.slice(4).map(async name =>
      fs.readFile(path.join(ctx.distDir, path.basename(name)), "utf8")));
    const pluginDist = path.join(p.pluginDir, "dist");
    const pluginRules = path.join(p.pluginDir, "rules");
    await fs.mkdir(pluginDist, { recursive: true });
    await fs.mkdir(pluginRules, { recursive: true });

    await writeTextFileAtomic(path.join(pluginDist, "mcp-server.mjs"), runtime[0]!);
    await writeTextFileAtomic(path.join(pluginDist, "hook-bridge.mjs"), runtime[1]!);
    changes.push(`Copied bundled runtime to ${pluginDist}`);

    const { pluginJson, mcpConfig, hooksJson } = pluginDocuments(ctx.version, plan.tools);
    await writeJsonFileAtomic(path.join(p.pluginDir, "plugin.json"), pluginJson);
    await writeJsonFileAtomic(path.join(p.pluginDir, "mcp_config.json"), mcpConfig);
    await writeJsonFileAtomic(path.join(p.pluginDir, "hooks.json"), hooksJson);
    await writeTextFileAtomic(
      path.join(pluginRules, "AGENTS.md"),
      `${buildRoutingRulesMarkdown("antigravity", plan.tools)}\n`,
    );
    changes.push(`Wrote plugin.json, mcp_config.json, hooks.json, rules/AGENTS.md in ${p.pluginDir}`);

    const agyBin = await findExecutable("agy", ctx.env);
    if (opts.replaceAgyFast && (await isLegacyAgyFastEnabled(p.configJson, p.legacyAgyFastDir))) {
      let disabled = false;
      if (agyBin) {
        const res = await execBinaryAsync(agyBin, ["plugin", "disable", "agy-fast"], {
          cwd: ctx.homeDir,
          env: ctx.env,
          timeoutMs: 10_000,
        }).catch(() => null);
        if (res && res.exitCode === 0) {
          disabled = true;
          changes.push("Disabled legacy 'agy-fast' via agy plugin disable");
        }
      }
      if (!disabled) {
        const { config: cfg, plugins } = await pluginSettings(p.configJson);
        plugins["agy-fast"] = { ...(plugins["agy-fast"] ?? {}), enabled: false };
        cfg.plugins = plugins;
        await writeJsonFileAtomic(p.configJson, cfg);
        changes.push(`Disabled legacy 'agy-fast' in ${p.configJson}`);
      }
    }

    if (agyBin) {
      const enRes = await execBinaryAsync(agyBin, ["plugin", "enable", "agent-fast"], {
        cwd: ctx.homeDir,
        env: ctx.env,
        timeoutMs: 10_000,
      }).catch(() => null);
      if (enRes && enRes.exitCode === 0) {
        changes.push("Enabled 'agent-fast' via agy plugin enable");
      } else {
        const { config: cfg, plugins } = await pluginSettings(p.configJson);
        plugins["agent-fast"] = { ...(plugins["agent-fast"] ?? {}), enabled: true };
        cfg.plugins = plugins;
        await writeJsonFileAtomic(p.configJson, cfg);
        changes.push(`Enabled 'agent-fast' in ${p.configJson}`);
      }
    }

    return {
      host: "antigravity",
      status: "installed",
      deliveryMode: "plugin",
      tools: plan.tools,
      changes,
      warnings,
    };
  },

  async uninstall(ctx: AdapterContext, opts: { dryRun: boolean }): Promise<UninstallOutcome> {
    const p = antigravityPaths(ctx.homeDir);
    await validatePlugin(p, ctx.distDir);
    if (!(await pathExists(p.pluginDir))) {
      return { host: "antigravity", status: "not-installed", changes: [], warnings: [] };
    }
    const changes = [`Remove managed plugin files from ${p.pluginDir}`];
    if (opts.dryRun) {
      return { host: "antigravity", status: "dry-run", changes, warnings: [] };
    }
    const agyBin = await findExecutable("agy", ctx.env);
    if (agyBin) {
      await execBinaryAsync(agyBin, ["plugin", "disable", "agent-fast"], {
        cwd: ctx.homeDir,
        env: ctx.env,
        timeoutMs: 8_000,
      }).catch(() => null);
    }
    const { config, plugins } = await pluginSettings(p.configJson);
    if ("agent-fast" in plugins) {
      const entry = requireObject(plugins["agent-fast"], p.configJson);
      delete entry.enabled;
      if (!Object.keys(entry).length) delete plugins["agent-fast"];
      await writeJsonFileAtomic(p.configJson, config);
      changes.push(`Cleaned 'agent-fast' entry from ${p.configJson}`);
    }
    for (const file of pluginFiles) await fs.rm(path.join(p.pluginDir, file), { force: true });
    for (const dir of ["dist", "rules", "."]) {
      await fs.rmdir(path.join(p.pluginDir, dir)).catch(error => {
        if (!["ENOENT", "ENOTEMPTY", "EEXIST"].includes(error.code)) throw error;
      });
    }
    return { host: "antigravity", status: "uninstalled", changes, warnings: [] };
  },

  async doctor(ctx: AdapterContext): Promise<DoctorResult> {
    const p = antigravityPaths(ctx.homeDir);
    const det = await this.detect(ctx);
    const details = [...det.details];
    const warnings = [...det.warnings];
    let healthy = det.configured;

    if (det.configured && det.binaryPath) {
      const val = await execBinaryAsync(
        det.binaryPath,
        ["plugin", "validate", "--strict", p.pluginDir],
        { cwd: ctx.homeDir, env: ctx.env, timeoutMs: 10_000 },
      ).catch(() => null);
      if (val && val.exitCode === 0) {
        details.push("agy plugin validate --strict: PASSED");
      } else if (val) {
        healthy = false;
        warnings.push(
          `agy plugin validate --strict failed: ${(val.stderr || val.stdout).trim().slice(0, 200)}`,
        );
      }
    }

    const legacyEnabled = await isLegacyAgyFastEnabled(p.configJson, p.legacyAgyFastDir);
    if (det.configured && legacyEnabled) {
      healthy = false;
    }

    return {
      host: "antigravity",
      displayName: this.displayName,
      detected: det.installed,
      configured: det.configured,
      healthy: det.configured ? healthy : !det.installed,
      deliveryMode: this.deliveryMode,
      summary: det.configured
        ? healthy
          ? "Configured (native plugin + 5 eager MCP tools + SessionStart hook)"
          : "Configured with warnings"
        : det.installed
          ? legacyEnabled
            ? "Detected (currently using legacy agy-fast; run install --replace-agy-fast to migrate)"
            : "Detected (not yet configured)"
          : "Not detected",
      details,
      warnings,
    };
  },
};
