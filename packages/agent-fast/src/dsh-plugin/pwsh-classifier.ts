/**
 * Conservative, pure classifier for the DSH `pwsh` read-only fast path.
 *
 * Only commands whose real PowerShell output can be reproduced faithfully map
 * to a fast-path plan. Everything else (pipes, redirection, assignments,
 * multiple statements, side effects, unknown/complex flags, table output,
 * ambiguous quoting, unsupported shell syntax) is a passthrough with a
 * human-readable reason so the real `pwsh` tool executes it untouched.
 */
import { validateReadonlyGitArgs } from "../engine/tools/batch-search.js";

export interface PwshListPlan {
  kind: "list";
  /** Directory path relative to the session cwd (or absolute inside it). */
  path: string;
}

export interface PwshReadPlan {
  kind: "read";
  path: string;
  first?: number;
  tail?: number;
}

export interface PwshGitPlan {
  kind: "git";
  /** Space-joined git command including the leading `git`. */
  command: string;
  /** Arguments passed directly to the git executable (no shell). */
  args: string[];
}

export type PwshFastPathPlan = PwshListPlan | PwshReadPlan | PwshGitPlan;

export type PwshCommandClassification =
  | { kind: "fastpath"; plan: PwshFastPathPlan }
  | { kind: "passthrough"; reason: string };

interface Token {
  text: string;
  quoted: boolean;
}

type TokenizeResult = { ok: true; tokens: Token[] } | { ok: false; reason: string };

function passthrough(reason: string): PwshCommandClassification {
  return { kind: "passthrough", reason };
}

const DISALLOWED_UNQUOTED_SYNTAX: Record<string, string> = {
  "|": "pipeline or logical operator '|'",
  "&": "command chaining or call operator '&'",
  ";": "multiple statements ';'",
  "<": "input redirection '<'",
  ">": "output redirection '>'",
  "$": "variable, assignment, or subexpression '$'",
  "@": "array or splatting operator '@'",
  "#": "comment or parse ambiguity '#'",
  "`": "PowerShell escape or line continuation '`'",
  "(": "parenthesized expression '('",
  ")": "parenthesized expression ')'",
  "{": "script block '{'",
  "}": "script block '}'",
  "!": "negation or operator '!'",
  "%": "operator or alias '%'",
  ",": "array separator ','",
  "=": "assignment or operator '='",
};

const SYNTAX_CHAR_SET = new Set(Object.keys(DISALLOWED_UNQUOTED_SYNTAX));

function tokenizePowerShell(command: string): TokenizeResult {
  const tokens: Token[] = [];
  let i = 0;
  while (i < command.length) {
    while (i < command.length && /\s/.test(command[i]!)) i += 1;
    if (i >= command.length) break;
    const first = command[i]!;
    if (first === "'" || first === '"') {
      const quote = first;
      i += 1;
      let text = "";
      let closed = false;
      while (i < command.length) {
        const ch = command[i]!;
        if (quote === "'") {
          if (ch === "'") {
            if (command[i + 1] === "'") {
              text += "'";
              i += 2;
              continue;
            }
            i += 1;
            closed = true;
            break;
          }
          text += ch;
          i += 1;
          continue;
        }
        // Double-quoted strings expand variables and backtick escapes in PowerShell.
        if (ch === "$") return { ok: false, reason: "variable expansion inside double quotes" };
        if (ch === "`") return { ok: false, reason: "backtick escape inside double quotes" };
        if (ch === '"') {
          i += 1;
          closed = true;
          break;
        }
        text += ch;
        i += 1;
      }
      if (!closed) return { ok: false, reason: "unterminated quoted string" };
      if (i < command.length && !/\s/.test(command[i]!)) {
        return { ok: false, reason: "ambiguous mixed quoted/unquoted token" };
      }
      tokens.push({ text, quoted: true });
      continue;
    }
    let text = "";
    while (i < command.length && !/\s/.test(command[i]!)) {
      const ch = command[i]!;
      if (ch === "'" || ch === '"') {
        return { ok: false, reason: "ambiguous mixed quoted/unquoted token" };
      }
      const syntaxReason = DISALLOWED_UNQUOTED_SYNTAX[ch];
      if (syntaxReason) return { ok: false, reason: syntaxReason };
      if (SYNTAX_CHAR_SET.has(ch)) {
        return { ok: false, reason: `unsupported shell metacharacter '${ch}'` };
      }
      text += ch;
      i += 1;
    }
    if (!text) return { ok: false, reason: "empty token" };
    tokens.push({ text, quoted: false });
  }
  return { ok: true, tokens };
}

function isFlagToken(token: Token): boolean {
  return !token.quoted && token.text.startsWith("-");
}

const PATH_WILDCARD_RE = /[*?[\]]/;

function validatePathToken(
  token: Token | undefined,
  label: string,
): { ok: true; value: string } | { ok: false; reason: string } {
  if (!token || !token.text) return { ok: false, reason: `missing ${label}` };
  const value = token.text;
  if (value.includes("\0")) return { ok: false, reason: `${label} contains a NUL byte` };
  if (PATH_WILDCARD_RE.test(value)) {
    return { ok: false, reason: `${label} contains wildcard characters` };
  }
  if (/(?:^|[\\/])~/.test(value)) {
    return { ok: false, reason: `${label} uses home-directory expansion` };
  }
  return { ok: true, value };
}

function parsePositiveLimit(
  token: Token | undefined,
  flag: string,
): { ok: true; value: number } | { ok: false; reason: string } {
  if (!token || !token.text) return { ok: false, reason: `missing value for ${flag}` };
  const raw = token.text;
  if (!/^\d+$/.test(raw)) return { ok: false, reason: `invalid numeric value for ${flag}` };
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < 1 || value > 100_000) {
    return { ok: false, reason: `out-of-range numeric value for ${flag}` };
  }
  return { ok: true, value };
}

function parseListArgs(tokens: Token[], commandName: string): PwshCommandClassification {
  let pathToken: Token | undefined;
  let namesOnly = false;

  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i]!;
    if (isFlagToken(token)) {
      const flag = token.text.toLowerCase();
      if (flag === "-path") {
        if (pathToken) return passthrough(`repeated -Path in ${commandName}`);
        const value = tokens[++i];
        if (!value || isFlagToken(value)) return passthrough(`missing value for -Path in ${commandName}`);
        pathToken = value;
      } else if (flag === "-name") {
        namesOnly = true;
      } else {
        return passthrough(`unsupported flag '${token.text}' for ${commandName} (only -Name is byte-faithful)`);
      }
      continue;
    }
    if (pathToken) return passthrough(`multiple paths for ${commandName}`);
    pathToken = token;
  }

  if (!namesOnly) {
    return passthrough(`${commandName} without -Name prints a PowerShell table; not in the byte-faithful fast path`);
  }
  let planPath = ".";
  if (pathToken) {
    const resolved = validatePathToken(pathToken, "path");
    if (!resolved.ok) return passthrough(resolved.reason);
    planPath = resolved.value;
  }
  return {
    kind: "fastpath",
    plan: { kind: "list", path: planPath },
  };
}

function parseReadArgs(tokens: Token[], commandName: string): PwshCommandClassification {
  let pathToken: Token | undefined;
  let first: number | undefined;
  let tail: number | undefined;

  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i]!;
    if (isFlagToken(token)) {
      const flag = token.text.toLowerCase();
      if (flag === "-path") {
        if (pathToken) return passthrough(`repeated -Path in ${commandName}`);
        const value = tokens[++i];
        if (!value || isFlagToken(value)) return passthrough(`missing value for -Path in ${commandName}`);
        pathToken = value;
        continue;
      }
      if (flag === "-totalcount" || flag === "-first" || flag === "-head") {
        if (first !== undefined) return passthrough(`repeated or conflicting limit flag '${token.text}'`);
        const parsed = parsePositiveLimit(tokens[++i], token.text);
        if (!parsed.ok) return passthrough(parsed.reason);
        first = parsed.value;
        continue;
      }
      if (flag === "-tail" || flag === "-last") {
        if (tail !== undefined) return passthrough(`repeated or conflicting limit flag '${token.text}'`);
        const parsed = parsePositiveLimit(tokens[++i], token.text);
        if (!parsed.ok) return passthrough(parsed.reason);
        tail = parsed.value;
        continue;
      }
      return passthrough(`unsupported flag '${token.text}' for ${commandName}`);
    }
    if (pathToken) return passthrough(`multiple paths for ${commandName}`);
    pathToken = token;
  }

  if (!pathToken) return passthrough(`missing file path for ${commandName}`);
  if (first !== undefined && tail !== undefined) {
    return passthrough("both -First/-TotalCount and -Tail are not supported together");
  }
  const resolved = validatePathToken(pathToken, "path");
  if (!resolved.ok) return passthrough(resolved.reason);
  return {
    kind: "fastpath",
    plan: {
      kind: "read",
      path: resolved.value,
      ...(first !== undefined ? { first } : {}),
      ...(tail !== undefined ? { tail } : {}),
    },
  };
}

const GIT_SAFE_TOKEN_RE = /^[A-Za-z0-9._:/@+-]+$/;
const GIT_SUBCOMMANDS = new Set(["status", "log", "grep", "diff"]);

function parseGitArgs(tokens: Token[]): PwshCommandClassification {
  if (tokens.length < 2) return passthrough("git fast path requires a subcommand");
  for (const token of tokens) {
    if (!GIT_SAFE_TOKEN_RE.test(token.text)) {
      return passthrough("git fast path only accepts simple token-safe arguments");
    }
  }
  const subcommand = tokens[1]!.text.toLowerCase();
  if (subcommand.startsWith("-")) {
    return passthrough("git global flags are not supported by the fast path");
  }
  if (!GIT_SUBCOMMANDS.has(subcommand)) {
    return passthrough(`git subcommand '${subcommand}' is not in the fast-path allowlist`);
  }
  const joined = tokens.map((token) => token.text).join(" ");
  try {
    const validated = validateReadonlyGitArgs(joined);
    if (!validated.includes(subcommand)) return passthrough("git args failed read-only validation");
  } catch (err) {
    return passthrough(
      `git args failed read-only validation: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  return {
    kind: "fastpath",
    plan: {
      kind: "git",
      command: joined,
      args: tokens.slice(1).map((token) => token.text),
    },
  };
}

export function classifyPwshCommand(command: unknown): PwshCommandClassification {
  if (typeof command !== "string" || !command.trim()) {
    return passthrough("empty or non-string command");
  }
  if (command.length > 4000) return passthrough("command is too long for the fast path");
  if (/[\r\n\0]/.test(command)) return passthrough("multiple statements or line break");

  const tokenized = tokenizePowerShell(command);
  if (!tokenized.ok) return passthrough(tokenized.reason);
  const tokens = tokenized.tokens;
  if (tokens.length === 0) return passthrough("empty command");
  const commandToken = tokens[0]!;
  if (commandToken.quoted) return passthrough("quoted command name");
  const commandName = commandToken.text.toLowerCase();
  const rest = tokens.slice(1);

  switch (commandName) {
    case "get-childitem":
    case "gci":
    case "ls":
    case "dir":
      return parseListArgs(rest, commandToken.text);
    case "get-content":
    case "gc":
    case "cat":
    case "type":
      return parseReadArgs(rest, commandToken.text);
    case "git":
      return parseGitArgs(tokens);
    default:
      return passthrough(
        `command '${commandToken.text}' is not in the byte-faithful read-only allowlist`,
      );
  }
}
