import os from "node:os";
import { readSync, writeSync } from "node:fs";
import { grant } from "../core/pilot.js";
import { evidence } from "../core/evidence.js";
import { recall } from "../core/replay.js";
import { readHookStdin, runHookSessionStart } from "./hook-bridge.js";

const argv = process.argv.slice(2);
// macOS gate uses CLOCK_UPTIME_RAW, the same clock as libuv hrtime.
const clockMs = () => Number(process.hrtime.bigint() / 1_000_000n);
const gated = argv[0] === "user-prompt-submit" && argv[3] === "--deadline-ms";
const deadline = gated ? Number(argv[4]) : Infinity;
const trace =
  gated && argv[5] === "--trace-stages"
    ? (stage: string) => {
        try {
          writeSync(2, stage + " " + clockMs() + "\n");
        } catch {
          /* Diagnostic output must never affect the hook. */
        }
      }
    : undefined;
const sub = argv[0] === "session-start" ? argv.slice(1) : argv;
// The native gate writes one bounded JSON document, closes the pipe, and
// supervises this process. Avoid a second timer racing stdin under load.
function readGateInput() {
  const bytes = Buffer.alloc(65537);
  let size = 0;
  while (size < bytes.length && clockMs() < deadline) {
    const n = readSync(0, bytes, size, bytes.length - size, null);
    if (!n) return bytes.toString("utf8", 0, size);
    size += n;
  }
  trace?.(size === bytes.length ? "invalid" : "budget");
  return "{}";
}

async function dispatch() {
  if (argv[0] === "pilot-status") {
    const host = argv[1];
    const g = grant(host, process.cwd());
    const prompt =
      host === "codex"
        ? "UserPromptSubmit"
        : host === "antigravity"
          ? "PreInvocation"
          : host === "dsh"
            ? "agent/pre-step"
            : null;
    process.stdout.write(
      JSON.stringify({
        mode: g?.mode ?? "off",
        prompt,
        approvedFiles: g?.files.length ?? 0,
        logs: g?.mode === "logs" ? "run_checks" : null,
        registration: "not checked",
        delivery: "not observed",
      }) + "\n",
    );
    return 0;
  }
  if (argv[0] === "recall") {
    try {
      process.stdout.write(
        JSON.stringify(recall(argv[1], argv[2], Number(argv[3]))) + "\n",
      );
      return 0;
    } catch {
      process.stderr.write("Replay unavailable\n");
      return 1;
    }
  }
  if (argv[0] === "pre-invocation") {
    const input = JSON.parse(await readHookStdin(process.stdin, 50));
    const cwd = input.cwd;
    const message =
      argv[1] === "--host" &&
      argv[2] === "antigravity" &&
      input.hookEventName === "PreInvocation" &&
      input.invocationNum === 0 &&
      typeof input.conversationId === "string" &&
      input.conversationId &&
      input.rootConversationId === input.conversationId &&
      typeof cwd === "string" &&
      Array.isArray(input.workspacePaths) &&
      (input.workspacePaths.length === 1 ||
        (argv.includes("--daily") &&
          input.workspacePaths.length === 2 &&
          input.workspacePaths[1] === process.env.ORCA_CHAT_SCRATCH_DIR &&
          typeof input.workspacePaths[1] === "string" &&
          input.workspacePaths[1].startsWith(
            os.homedir() + "/Library/Application Support/orca/chat-scratch/",
          ) &&
          /^[a-f0-9]{32}$/.test(input.workspacePaths[1].split("/").at(-1) ?? ""))) &&
      input.workspacePaths[0] === cwd &&
      evidence("antigravity", cwd, input.lastUserInput);
    process.stdout.write(
      JSON.stringify(
        message ? { injectSteps: [{ userMessage: message }] } : {},
      ) + "\n",
    );
    return 0;
  }
  if (argv[0] !== "user-prompt-submit") return runHookSessionStart(sub);
  trace?.("ready");
  const left = deadline - clockMs();
  if (!(left > 0)) {
    trace?.("budget");
    process.stdout.write("{}\n");
    return 0;
  }
  const input = JSON.parse(
    gated ? readGateInput() : await readHookStdin(process.stdin, 25),
  );
  trace?.("input");
  const additionalContext =
    argv[1] === "--host" &&
    argv[2] === "codex" &&
    input.hook_event_name === "UserPromptSubmit" &&
    input.cwd === process.cwd() &&
    deadline > clockMs() &&
    evidence("codex", input.cwd, input.prompt, [], deadline - clockMs(), trace);
  trace?.(
    additionalContext ? "offer" : deadline <= clockMs() ? "budget" : "empty",
  );
  process.stdout.write(
    JSON.stringify(
      additionalContext
        ? {
            hookSpecificOutput: {
              hookEventName: "UserPromptSubmit",
              additionalContext,
            },
          }
        : {},
    ) + "\n",
  );
  return 0;
}
dispatch()
  .then((code) => {
    process.exitCode = code;
  })
  .catch(() => {
    trace?.("exception");
    process.stdout.write("{}\n");
    process.exitCode = 0;
  });
