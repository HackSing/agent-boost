import type { AgyFastToolName } from "../engine/mcp-server-core.js";

export type ToolName = AgyFastToolName;

export type HostId = "antigravity" | "claude" | "codex" | "dsh" | "pi" | "orca";

export type InstallableHostId = Exclude<HostId, "orca">;

export type HookHostId = "antigravity" | "claude" | "codex" | "pi" | "raw";

export type DeliveryMode = "plugin" | "mcp-trimmed" | "cli-skill" | "workbench";

export type ToolProfile = "default" | "full" | "readonly" | "minimal";

export type DshTransport = "native" | "mcp";

export interface BudgetPolicy {
  host: HostId | "generic";
  /** Target inline UTF-8 byte cap per tool call. */
  inlineMaxBytes: number;
  /** Snapshot UTF-8 byte cap at SessionStart. */
  snapshotMaxBytes: number;
  /** Human-readable rationale for this host's cap. */
  rationale: string;
}

export interface HostDetection {
  installed: boolean;
  configured: boolean;
  binaryPath?: string;
  configPaths: string[];
  details: string[];
  warnings: string[];
}

export interface InstallPlan {
  host: HostId;
  deliveryMode: DeliveryMode;
  tools: ToolName[];
  actions: string[];
  warnings: string[];
}

export interface AdapterContext {
  homeDir: string;
  env: NodeJS.ProcessEnv;
  /** Directory containing built agent-fast dist/*.mjs artifacts. */
  distDir: string;
  /** Root directory of the agent-fast package/repo. */
  packageRoot: string;
  version: string;
}

export interface InstallOptions {
  dryRun: boolean;
  profile: ToolProfile;
  replaceAgyFast: boolean;
  installPiExtension: boolean;
  /** DSH delivery transport; native Cordis plugin by default, MCP as fallback. */
  dshTransport?: DshTransport;
  /** DSH plugin read-only pwsh fast path (native rows); defaults to true. */
  dshInterceptPwsh?: boolean;
}

export interface InstallOutcome {
  host: HostId;
  status: "installed" | "dry-run" | "skipped" | "error";
  deliveryMode: DeliveryMode;
  tools: ToolName[];
  changes: string[];
  warnings: string[];
  error?: string;
}

export interface UninstallOutcome {
  host: HostId;
  status: "uninstalled" | "dry-run" | "not-installed" | "error";
  changes: string[];
  warnings: string[];
  error?: string;
}

export interface DoctorResult {
  host: HostId;
  displayName: string;
  detected: boolean;
  configured: boolean;
  healthy: boolean;
  deliveryMode: DeliveryMode;
  summary: string;
  details: string[];
  warnings: string[];
}

export interface HostAdapter {
  readonly id: HostId;
  readonly displayName: string;
  readonly deliveryMode: DeliveryMode;
  readonly defaultTools: readonly ToolName[];
  readonly budget: BudgetPolicy;
  detect(ctx: AdapterContext): Promise<HostDetection>;
  plan(ctx: AdapterContext, opts: InstallOptions): Promise<InstallPlan>;
  install(ctx: AdapterContext, opts: InstallOptions): Promise<InstallOutcome>;
  uninstall(ctx: AdapterContext, opts: { dryRun: boolean }): Promise<UninstallOutcome>;
  doctor(ctx: AdapterContext): Promise<DoctorResult>;
}
