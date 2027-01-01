import { createHash } from "node:crypto";
import readline from "node:readline";
import chalk from "chalk";
import type { ClawConfig } from "../config.js";
import { updateUserSettings } from "../config.js";
import type { PermissionDecision, PermissionMeta } from "../tools/types.js";
import { analyzeShell } from "./shell.js";
import { accessKey, isUnsupportedPathRule, ruleCovers, ruleTouches, type PathAccess } from "../access.js";

export type PermissionMode = ClawConfig["permissionMode"];

export type PermissionAnswer = "yes" | "no" | "always" | "save";

export type Prompter = ((req: {
  tool: string;
  key: string;
  input: unknown;
  /** Why this needs asking, when the input doesn't make it obvious. */
  note?: string;
}) => Promise<PermissionAnswer>) & { close?: () => void };

interface Approval {
  pattern: string;
}

export class PermissionManager {
  private sessionAllows: Approval[] = [];
  private prompter: Prompter;
  /** Tool calls run in parallel but there is one screen: ask one at a time. */
  private queue: Promise<unknown> = Promise.resolve();
  constructor(private config: ClawConfig, prompter?: Prompter) {
    this.prompter = prompter ?? readlinePrompter();
    for (const rule of config.deniedTools.filter(isUnsupportedPathRule)) {
      console.error(chalk.yellow(`[claw] deniedTools rule ${visibleText(rule)} has no effect: use a path, or a folder ending in /**`));
    }
  }

  /** Let go of the terminal. An open reader keeps the process from exiting. */
  close(): void {
    this.prompter.close?.();
  }

  setPrompter(p: Prompter) {
    this.prompter = p;
  }

  setMode(mode: PermissionMode) {
    this.config.permissionMode = mode;
  }

  get mode(): PermissionMode {
    return this.config.permissionMode;
  }

  async check(
    toolName: string,
    input: unknown,
    meta?: PermissionMeta
  ): Promise<PermissionDecision> {
    // Leaving the sandbox is its own decision. No general Bash rule and no mode
    // makes it, or an injected prompt would only have to ask.
    const secretsKey = this.config.sandbox && toolName === "Bash" && (input as any)?.with_secrets === true ? `BashWithSecrets(${exactKey(String((input as any).command))})` : null;
    const secretsAllowed = () => this.allowRules().includes(secretsKey!);

    if (this.config.permissionMode === "bypassPermissions") {
      if (secretsKey === null || secretsAllowed()) return { allow: true };
      return { allow: false, reason: "with_secrets needs the user's approval, and permission prompts are off" };
    }

    if (meta?.access) {
      if (matchesAny(toolName, this.config.deniedTools)) {
        return { allow: false, reason: `denied by config (${toolName})` };
      }
      for (const a of meta.access) {
        const rule = this.config.deniedTools.find((d) => ruleTouches(d, a, this.config.workdir));
        if (rule) return { allow: false, reason: `denied by config (${rule})` };
      }
      const asking = meta.access.filter((a) => a.outside || a.secret);
      for (const a of asking) {
        const decision = await this.checkPath(toolName, input, a);
        if (!decision.allow) return decision;
      }
      // Reading inside the project is free. Writes there follow the usual rules.
      if (asking.length > 0 || meta.mutates === false) return { allow: true };
    }

    const { key, segmentKeys, opaque } = describeKeys(toolName, input);

    // Deny wins, and it is tested against EVERY command in a chain — otherwise
    // `deniedTools: ["Bash(rm:*)"]` would sit out `git status && rm -rf ~`.
    for (const candidate of [key, ...segmentKeys]) {
      if (matchesAny(candidate, this.config.deniedTools)) {
        return { allow: false, reason: `denied by config (${candidate})` };
      }
    }
    if (secretsKey !== null) {
      if (secretsAllowed()) return { allow: true };
      if (this.config.permissionMode === "plan") return { allow: false, reason: "plan mode — propose changes instead of executing them" };
      return this.ask({ tool: toolName, key: secretsKey, input, note: "Runs outside the sandbox: it can read your keys, .env files and other projects." }, secretsAllowed);
    }
    // With per-command deny rules in force, a command line that could not be
    // read in full may hide a denied one. A blanket "Bash" allow is not enough
    // then; only approval of this exact command is.
    const exactOnly = opaque === true && this.config.deniedTools.some((d) => d.startsWith("Bash("));
    const isAllowed = () => {
      const allows = this.allowRules();
      return exactOnly ? allows.includes(key) : matchesAny(key, allows);
    };
    if (isAllowed()) return { allow: true };

    if (this.config.permissionMode === "acceptEdits") {
      if (toolName === "Write" || toolName === "Edit") return { allow: true };
    }
    if (this.config.permissionMode === "plan") {
      // Plan mode forbids changing things, not looking at them. WebFetch and
      // WebSearch carry needsPermission, so a blanket deny blocked the research
      // the plan-mode prompt explicitly tells the model to do.
      if (meta?.mutates === false) return { allow: true };
      return { allow: false, reason: "plan mode — propose changes instead of executing them" };
    }
    return this.ask({ tool: toolName, key, input }, isAllowed);
  }

  private allowRules(): string[] {
    return [...this.config.allowedTools, ...this.sessionAllows.map((a) => a.pattern)];
  }

  /**
   * A path outside the project, or a file with secrets, needs a rule or an
   * answer of its own. A bare "Read" or "Write" rule, acceptEdits and plan mode
   * only speak for the ordinary files of the project.
   */
  private async checkPath(tool: string, input: unknown, a: PathAccess): Promise<PermissionDecision> {
    const isAllowed = () => this.allowRules().some((r) => ruleCovers(r, a));
    if (isAllowed()) return { allow: true };
    if (a.write && this.config.permissionMode === "plan") {
      return { allow: false, reason: "plan mode — propose changes instead of executing them" };
    }
    const key = accessKey(a);
    const note = a.write
      ? `Writes ${a.path}, which is outside the project or can run commands later.`
      : `Reads ${a.path}, which ${[a.secret && "usually holds secrets", a.outside && "is outside the project"].filter(Boolean).join(" and ")}. The model provider will receive its content.`;
    const decision = await this.ask({ tool, key, input, note }, isAllowed);
    return decision.allow ? decision : { allow: false, reason: `the user did not allow ${key}` };
  }

  private ask(req: Parameters<Prompter>[0], isAllowed: () => boolean): Promise<PermissionDecision> {
    const turn = this.queue.then(() => {
      // An "always" given while this one waited may already cover it.
      if (isAllowed()) return { allow: true } as const;
      return this.prompt(req);
    });
    this.queue = turn.catch(() => {});
    return turn;
  }

  private async prompt(req: Parameters<Prompter>[0]): Promise<PermissionDecision> {
    const { key } = req;
    const answer = await this.prompter(req);
    if (answer === "yes") return { allow: true };
    if (answer === "always") {
      // Scope "always" to the described key (e.g. Bash(npm:*)), not the bare
      // tool name — otherwise approving one Bash command would whitelist
      // every future Bash invocation in the session.
      this.sessionAllows.push({ pattern: key });
      return { allow: true };
    }
    if (answer === "save") {
      this.config.allowedTools.push(key);
      // Add to the user's own list. Writing config.allowedTools back would make
      // a trusted project's rules apply to every other project.
      updateUserSettings(this.config, (current) => {
        const own: string[] = Array.isArray(current.allowedTools) ? current.allowedTools : [];
        if (!own.includes(key)) current.allowedTools = [...own, key];
      });
      return { allow: true };
    }
    return { allow: false, reason: "user denied" };
  }
}

export interface PermissionKeys {
  /** What allow rules match, and what "always" / "save" remember. */
  key: string;
  /** One key per program the command might start. Deny rules test all of them. */
  segmentKeys: string[];
  /** The command could not be read in full, so segmentKeys may be incomplete. */
  opaque?: boolean;
}

/** Build the strings that permission rules are matched against. */
export function describeKeys(tool: string, input: unknown): PermissionKeys {
  if (tool === "Bash" && input && typeof (input as any).command === "string") {
    return describeBash((input as any).command as string);
  }
  if (tool === "WebFetch" && input && typeof (input as any).url === "string") {
    // Scope to the host. A bare "WebFetch" key meant one "always" answer
    // approved every later URL, including cloud metadata and localhost.
    let host: string;
    try {
      host = new URL((input as any).url).host || "(no host)";
    } catch {
      host = "(invalid url)";
    }
    return { key: `WebFetch(${host})`, segmentKeys: [] };
  }
  return { key: tool, segmentKeys: [] };
}

const MAX_CHAIN_KEY_LEN = 200;

/**
 * A rule like `Bash(git:*)` is a reusable grant, so it is minted only for a
 * command line that was read in full and runs one plainly-named program. The
 * name is kept as written: approving `git` does not approve `./git`.
 *
 * Everything else gets a `Bash(chain:…)` key that matches only the identical
 * command. If the readable form is shortened or normalized, a hash of the
 * original is appended so that two different commands never share a key.
 */
function describeBash(command: string): PermissionKeys {
  const { reusableWord, commands, opaque } = analyzeShell(command);
  const segmentKeys = commands.map((c) => `Bash(${c}:*)`);
  if (reusableWord !== null) return { key: `Bash(${reusableWord}:*)`, segmentKeys, opaque };

  return { key: `Bash(chain:${exactKey(command)})`, segmentKeys, opaque };
}

/** Readable text that stands for this one command. */
function exactKey(command: string): string {
  const readable = command.replace(/\s+/g, " ").trim().slice(0, MAX_CHAIN_KEY_LEN);
  return readable === command ? command : `${readable} #sha256:${createHash("sha256").update(command, "utf8").digest("hex")}`;
}

// Permission rule syntax accepted by matchesAny:
//   "Read"            — exact tool name (matches the bare key "Read")
//   "Bash"            — any Bash invocation (matches "Bash(<anything>)")
//   "Bash:*"          — same as above (prefix wildcard)
//   "Bash(npm:*)"     — a single plain `npm …` command (exact described key)
//   "Bash(chain:…)"   — that one exact command line
// "Read(/a/**)" and "Write(/a/b)" rules are for paths: see access.ts.
function matchesAny(key: string, patterns: string[]): boolean {
  for (const pat of patterns) {
    if (pat === key) return true;
    if (pat.endsWith(":*")) {
      const prefix = pat.slice(0, -2);
      if (key.startsWith(prefix)) return true;
    }
    if (!pat.includes("(") && key.startsWith(pat + "(")) return true;
  }
  return false;
}

/**
 * Ask on the terminal. Pass the reader when one is already open: with two on
 * the same keyboard, the answer would reach both.
 */
export function readlinePrompter(shared?: readline.Interface): Prompter {
  let rl: readline.Interface | null = shared ?? null;
  const get = () => {
    if (!rl) rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    return rl;
  };
  const prompt: Prompter = ({ tool, key, input, note }) =>
    new Promise((resolve) => {
      const r = get();
      // stdin ending means nobody can answer. Without this the promise never
      // settles and the run just stops.
      const onClose = () => resolve("no");
      r.once("close", onClose);
      const command = (input as any)?.command;
      if (tool === "Bash" && typeof command === "string") {
        // The key is a summary; show what will actually run.
        process.stdout.write("\n" + visibleText(command));
      }
      if (note) process.stdout.write("\n" + visibleText(note));
      process.stdout.write(
        chalk.yellow(`\n? Allow ${chalk.bold(tool)} (${visibleText(key)})? `) +
          chalk.dim("[y]es / [n]o / [a]lways / [s]ave: ")
      );
      r.question("", (answer) => {
        r.off("close", onClose);
        const a = answer.trim().toLowerCase();
        if (a === "y" || a === "yes") return resolve("yes");
        if (a === "a" || a === "always") return resolve("always");
        if (a === "s" || a === "save") return resolve("save");
        resolve("no");
      });
    });
  prompt.close = () => {
    if (!shared) {
      rl?.close();
      rl = null;
    }
  };
  return prompt;
}

/**
 * Text for an approval prompt. Control and bidirectional-override characters
 * can make a terminal show something other than what will run, so print them
 * as escapes. Newlines and tabs stay.
 */
export function visibleText(s: string): string {
  return s.replace(
    /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2060-\u2069\ufeff]/g,
    (c) => "\\u" + c.charCodeAt(0).toString(16).padStart(4, "0")
  );
}
