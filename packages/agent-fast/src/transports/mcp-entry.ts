import pkg from "../../package.json" with { type: "json" };
import {
  createAgyFastServer,
  parseSchemaCompatMode,
  parseToolFilter,
  type AgyFastToolName,
  type SchemaCompatMode,
} from "../engine/mcp-server-core.js";
import { runAgyFastCli } from "../engine/cli-runner.js";
import { resolveToolsForHost } from "../core/budget.js";
import type { HostId, ToolProfile } from "../types/adapter.js";

export interface ParsedMcpEntryArgs {
  help: boolean;
  cliMode: boolean;
  cliArgv: string[];
  host: HostId | "generic";
  profile: ToolProfile;
  tools?: Set<AgyFastToolName>;
  schemaCompat?: SchemaCompatMode;
}

function parseHostFlag(raw: string): HostId | "generic" {
  const v = raw.trim().toLowerCase();
  if (
    v === "antigravity" ||
    v === "claude" ||
    v === "codex" ||
    v === "dsh" ||
    v === "pi" ||
    v === "orca" ||
    v === "generic"
  ) {
    return v;
  }
  throw new Error(
    `Invalid --host "${raw}". Expected: antigravity | claude | codex | dsh | pi | orca | generic.`,
  );
}

function parseProfileFlag(raw: string): ToolProfile {
  const v = raw.trim().toLowerCase();
  if (v === "default" || v === "full" || v === "readonly" || v === "minimal") {
    return v;
  }
  throw new Error(
    `Invalid --profile "${raw}". Expected: default | full | readonly | minimal.`,
  );
}

export function parseMcpEntryArgs(
  argv: readonly string[],
  env: NodeJS.ProcessEnv = process.env,
): ParsedMcpEntryArgs {
  if (argv[0] === "--cli") {
    return {
      help: false,
      cliMode: true,
      cliArgv: argv.slice(1),
      host: "generic",
      profile: "full",
    };
  }

  let host: HostId | "generic" = "generic";
  let profile: ToolProfile = "default";
  let tools: Set<AgyFastToolName> | undefined;
  let schemaCompat: SchemaCompatMode | undefined;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "-h" || arg === "--help") {
      return {
        help: true,
        cliMode: false,
        cliArgv: [],
        host,
        profile,
      };
    }
    if (arg === "--host" && argv[i + 1]) {
      host = parseHostFlag(argv[++i]);
    } else if (arg.startsWith("--host=")) {
      host = parseHostFlag(arg.slice("--host=".length));
    } else if (arg === "--profile" && argv[i + 1]) {
      profile = parseProfileFlag(argv[++i]);
    } else if (arg.startsWith("--profile=")) {
      profile = parseProfileFlag(arg.slice("--profile=".length));
    } else if (arg === "--tools" && argv[i + 1]) {
      tools = parseToolFilter(argv[++i], "--tools");
    } else if (arg.startsWith("--tools=")) {
      tools = parseToolFilter(arg.slice("--tools=".length), "--tools");
    } else if (arg === "--schema-compat" && argv[i + 1]) {
      const parsed = parseSchemaCompatMode(argv[++i]);
      if (!parsed) {
        throw new Error("Invalid --schema-compat value (expected: standard | minimal).");
      }
      schemaCompat = parsed;
    } else if (arg.startsWith("--schema-compat=")) {
      const parsed = parseSchemaCompatMode(arg.slice("--schema-compat=".length));
      if (!parsed) {
        throw new Error("Invalid --schema-compat value (expected: standard | minimal).");
      }
      schemaCompat = parsed;
    } else {
      throw new Error(`Unknown MCP option: ${arg}`);
    }
  }

  if (!tools) {
    const envTools = env.AGENT_FAST_TOOLS?.trim() || env.AGY_FAST_TOOLS?.trim();
    if (envTools) {
      tools = parseToolFilter(envTools, "AGENT_FAST_TOOLS");
    } else {
      tools = new Set(resolveToolsForHost(host, profile));
    }
  }

  if (!schemaCompat) {
    const envSchema =
      env.AGENT_FAST_SCHEMA_COMPAT?.trim() || env.AGY_FAST_SCHEMA_COMPAT?.trim();
    if (envSchema) {
      const parsed = parseSchemaCompatMode(envSchema);
      if (parsed) schemaCompat = parsed;
    }
  }

  return {
    help: false,
    cliMode: false,
    cliArgv: [],
    host,
    profile,
    tools,
    schemaCompat,
  };
}

export async function runMcpEntry(
  argv: readonly string[],
  env: NodeJS.ProcessEnv = process.env,
): Promise<number> {
  if (argv[0] === "--version" || argv[0] === "-v") {
    process.stdout.write(pkg.version + "\n");
    return 0;
  }
  const parsed = parseMcpEntryArgs(argv, env);
  if (parsed.help) {
    process.stdout.write(
      [
        "agent-fast MCP stdio & CLI server",
        "",
        "Usage:",
        "  agent-fast mcp [--host antigravity|claude|codex|dsh|pi|orca|generic] [--profile default|full|readonly|minimal]",
        "                 [--tools batch_search,quick_outline,...] [--schema-compat standard|minimal]",
        "  agent-fast-mcp --cli <search|outline|slice|edit|check> [args...]",
        "",
      ].join("\n"),
    );
    return 0;
  }

  if (parsed.cliMode) {
    return runAgyFastCli(parsed.cliArgv);
  }

  const server = createAgyFastServer({
    env,
    pilotHost: parsed.host === "dsh" ? "dsh_mcp" : parsed.host,
    serverInfo: { name: pkg.name, version: pkg.version },
    tools: parsed.tools,
    schemaCompat: parsed.schemaCompat,
  });
  server.listen();
  return 0;
}
