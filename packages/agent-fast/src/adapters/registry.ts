import type { HostAdapter, HostId, InstallableHostId } from "../types/adapter.js";
import { antigravityAdapter } from "./antigravity.js";
import { claudeAdapter } from "./claude.js";
import { codexAdapter } from "./codex.js";
import { dshAdapter } from "./dsh.js";
import { orcaAdapter } from "./orca.js";
import { piAdapter } from "./pi.js";

export const INSTALLABLE_ADAPTERS: readonly HostAdapter[] = [
  antigravityAdapter,
  claudeAdapter,
  codexAdapter,
  dshAdapter,
  piAdapter,
];

export const ALL_ADAPTERS: readonly HostAdapter[] = [
  ...INSTALLABLE_ADAPTERS,
  orcaAdapter,
];

const ADAPTER_MAP = new Map<HostId, HostAdapter>(
  ALL_ADAPTERS.map((a) => [a.id, a]),
);

export function getAdapter(id: HostId): HostAdapter {
  const found = ADAPTER_MAP.get(id);
  if (!found) {
    throw new Error(`Unknown host adapter: ${id}`);
  }
  return found;
}

export function isInstallableHostId(raw: string): raw is InstallableHostId {
  return INSTALLABLE_ADAPTERS.some((adapter) => adapter.id === raw);
}
