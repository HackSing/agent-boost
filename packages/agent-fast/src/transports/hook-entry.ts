import { runHookSessionStart } from "./hook-bridge.js";

const argv = process.argv.slice(2);
const sub = argv[0] === "session-start" ? argv.slice(1) : argv;
runHookSessionStart(sub)
  .then((code) => {
    process.exitCode = code;
  })
  .catch(() => {
    process.stdout.write("{}\n");
    process.exitCode = 0;
  });
