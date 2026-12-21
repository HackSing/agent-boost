import { attempt, count } from "./core/measure.js";
import { evidence } from "./core/evidence.js";
import { nativeSession } from "./core/native.js";
import { grant } from "./core/pilot.js";
import { replayPage } from "./core/replay.js";
import { runChecks } from "./engine/tools/run-checks.js";
import { runChecksParameters } from "./dsh-plugin/index.js";

export default function daily(pi: any) {
  pi.on("before_agent_start", (event: any, ctx: any) => {
    if (event.messageType !== "user" || event.images?.length) return;
    try {
      const text = evidence("pi", ctx.cwd, event.prompt);
      if (text)
        return {
          message: {
            customType: "agent-fast-evidence",
            content: text,
            display: false,
          },
        };
    } catch {
      /* preserve the original turn */
    }
  });
  const enabled = () =>
    nativeSession.run("registration", () => grant("pi", process.cwd())?.daily);
  if (!enabled()) return;
  pi.registerTool({
    name: "run_checks",
    label: "Fast checks",
    description:
      "Run independent checks in the current project with one-time consent. Replay via commands: [], replay and offset in this session.",
    parameters: runChecksParameters(),
    async execute(
      _id: string,
      args: any,
      signal: AbortSignal | undefined,
      _update: unknown,
      ctx: any,
    ) {
      const session = ctx.sessionManager.getSessionId();
      if (!session) throw Error("Session required");
      return nativeSession.run(session, () =>
        attempt("pi", ctx.cwd, "run_checks", args, async () => {
          const root = ctx.cwd;
          const scope = grant("pi", root);
          if (
            !scope?.daily ||
            (args.cwd && args.cwd !== root) ||
            !Array.isArray(args.commands)
          )
            throw Error("Unavailable");
          let text: string;
          if ("replay" in args || "offset" in args) {
            const page =
              !args.commands.length &&
              replayPage("pi", root, args.replay, args.offset);
            if (!page) throw Error("Replay unavailable");
            text = JSON.stringify(page);
          } else {
            const commands = structuredClone(args.commands);
            if (
              !commands.length ||
              commands.some(
                (s: any) =>
                  typeof s?.command !== "string" ||
                  s.cwd ||
                  /[\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]/.test(s.command),
              ) ||
              !ctx.hasUI ||
              !pi.getActiveTools().includes("bash") ||
              !(await ctx.ui.confirm(
                "Run once in " + root + "?",
                JSON.stringify(commands.map((s: any) => s.command)),
              )) ||
              signal?.aborted ||
              grant("pi", root)?.revision !== scope.revision ||
              !pi.getActiveTools().includes("bash")
            ) {
              count("rejected");
              throw Error("Checks not approved");
            }
            const result = await runChecks(
              { ...args, commands, cwd: root },
              undefined,
              "pi",
            );
            if (result.isError) throw Error(result.text);
            text = result.text;
          }
          return { content: [{ type: "text", text }], details: {} };
        }),
      );
    },
  });
}
