// Offline configuration primitives. No host detection, installation or trust probes.
export { resolveToolsForHost } from "../core/budget.js";
export { applyMarkedBlockUpsert, buildRoutingRulesMarkdown } from "./fs-helpers.js";
export { editSessionStart } from "./session-start.js";
export { checkCodexDraft } from "./codex-config.js";
export { buildCodexMcpToml, buildCodexHookCommand } from "./codex.js";
export { buildManagedHooksStateToml } from "./codex-hook-trust.js";
export { buildClaudeHookCommand } from "./claude.js";
export { pluginDocuments } from "./antigravity.js";
export { buildPosixShimContent, buildWindowsShimContent, buildPiSnapshotExtension } from "./pi.js";
export { parsePatch, editPatchSource, classifyPatch, buildNativePatch, draftRules } from "./dsh.js";
export { parse as parseToml } from "smol-toml";
