import type {
  BudgetPolicy,
  HostId,
  ToolName,
  ToolProfile,
} from "../types/adapter.js";

export const ALL_TOOLS: readonly ToolName[] = [
  "batch_search",
  "apply_edits",
  "read_slices",
  "quick_outline",
  "run_checks",
] as const;

export const TRIMMED_MCP_TOOLS: readonly ToolName[] = [
  "batch_search",
  "quick_outline",
  "read_slices",
  "run_checks",
] as const;

export const READONLY_TOOLS: readonly ToolName[] = [
  "batch_search",
  "quick_outline",
  "read_slices",
] as const;

export const MINIMAL_TOOLS: readonly ToolName[] = [
  "batch_search",
  "quick_outline",
] as const;

export const BUDGET_POLICIES: Readonly<Record<HostId | "generic", BudgetPolicy>> = {
  antigravity: {
    host: "antigravity",
    inlineMaxBytes: 8_800,
    snapshotMaxBytes: 1_536,
    rationale: "Stays below Antigravity's ~10 KB inline MCP spill threshold.",
  },
  claude: {
    host: "claude",
    inlineMaxBytes: 24_000,
    snapshotMaxBytes: 1_800,
    rationale: "Claude Code handles larger inline tool payloads without disk spilling; trimmed toolset keeps schema overhead low.",
  },
  codex: {
    host: "codex",
    inlineMaxBytes: 24_000,
    snapshotMaxBytes: 1_800,
    rationale: "Codex handles larger inline payloads; trimmed toolset preserves native editing while accelerating exploration and checks.",
  },
  dsh: {
    host: "dsh",
    inlineMaxBytes: 8_800,
    snapshotMaxBytes: 1_536,
    rationale: "Keep the engine's compact output limit for DSH and leave single-file edits to native tools.",
  },
  pi: {
    host: "pi",
    inlineMaxBytes: 16_000,
    snapshotMaxBytes: 1_200,
    rationale: "pi prioritizes ultra-low prompt overhead; CLI + on-demand skill avoids permanent MCP schema cost.",
  },
  orca: {
    host: "orca",
    inlineMaxBytes: 16_000,
    snapshotMaxBytes: 1_536,
    rationale: "Orca orchestrates heterogeneous agents across worktrees; each hosted agent applies its own budget.",
  },
  generic: {
    host: "generic",
    inlineMaxBytes: 16_000,
    snapshotMaxBytes: 1_536,
    rationale: "Balanced default cap for standard MCP/CLI clients.",
  },
};

export function getBudgetPolicy(host: HostId | "generic"): BudgetPolicy {
  return BUDGET_POLICIES[host] ?? BUDGET_POLICIES.generic;
}

export function resolveToolsForHost(
  host: HostId | "generic",
  profile: ToolProfile = "default",
): ToolName[] {
  if (profile === "full") return [...ALL_TOOLS];
  if (profile === "readonly") return [...READONLY_TOOLS];
  if (profile === "minimal") return [...MINIMAL_TOOLS];
  if (host === "antigravity") return [...ALL_TOOLS];
  if (host === "claude" || host === "codex" || host === "dsh") return [...TRIMMED_MCP_TOOLS];
  return [...ALL_TOOLS];
}
