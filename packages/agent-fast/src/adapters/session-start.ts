import { requireObject } from "./fs-helpers.js";

type Entry = Record<string, unknown>;

export function managedCommand(host: "claude" | "codex", command: unknown): boolean {
  if (typeof command !== "string") return false;
  const tag = host === "claude" ? "agent-fast-session-start" : "agent-fast-codex-session-start";
  const suffix = ` session-start --host ${host} --tag ${tag}`;
  return command.endsWith(suffix)
    && /^node "[^"\r\n]*[\\/]hook-bridge\.mjs"$/.test(command.slice(0, -suffix.length));
}

// Mutate the in-memory draft only. Positions refer to the original array on removal.
export function editSessionStart(doc: Entry, file: string, host: "claude" | "codex", command?: string) {
  const map = requireObject(doc.hooks === undefined ? {} : doc.hooks, file + ": hooks");
  const groups = map.SessionStart === undefined ? [] : map.SessionStart;
  if (!Array.isArray(groups)) throw new Error(`${file}: expected hooks.SessionStart array`);
  const matches: { groupIndex: number; hookIndex: number; handlers: Entry[] }[] = [];
  groups.forEach((value, groupIndex) => {
    const group = requireObject(value, file);
    const handlers = group.hooks === undefined ? [group] : group.hooks;
    if (!Array.isArray(handlers)) throw new Error(`${file}: expected SessionStart hooks array`);
    handlers.forEach((item, hookIndex) => {
      const handler = requireObject(item, file);
      if (managedCommand(host, handler.command)) {
        matches.push({ groupIndex, hookIndex, handlers });
      }
    });
  });
  if (matches.length > 1) throw new Error(`${file}: duplicate managed SessionStart handlers`);
  const found = matches[0];
  const groupIndex = found?.groupIndex ?? groups.length;
  const hookIndex = found?.hookIndex ?? 0;
  const removesGroup = found?.handlers.length === 1;
  if (command) {
    const handler = {
      type: "command", command, timeout: 5,
      ...(host === "codex" ? { statusMessage: "Injecting agent-fast workspace snapshot" } : {}),
    };
    if (found) Object.assign(found.handlers[hookIndex]!, handler);
    else groups.push({ hooks: [handler] });
    map.SessionStart = groups;
    doc.hooks = map;
  } else if (found) {
    if (removesGroup) groups.splice(groupIndex, 1);
    else found.handlers.splice(hookIndex, 1);
  }
  return { groupIndex, hookIndex, found: Boolean(found), removesGroup };
}
