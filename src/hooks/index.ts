import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import type { ClawConfig } from "../config.js";
import { coversCode, hookCode, hookItem, type ProjectItem } from "../project-items.js";
import { isApprovedItem, storedApproval } from "../trust.js";
import { commandEnv } from "../env.js";
import { visibleText } from "../permissions/index.js";

const EVENTS = [
  "PreToolUse",
  "PostToolUse",
  "UserPromptSubmit",
  "Stop",
  "SessionStart",
  "SessionEnd",
  "PreCompact",
  "SubagentStop",
] as const;
export type HookEvent = (typeof EVENTS)[number];

const GONE = "gone";

/** Hooks that can stand guard. One that may not run must not wave things through. */
const GUARDS: HookEvent[] = ["PreToolUse", "UserPromptSubmit"];

interface HookDefinition {
  event: HookEvent;
  matcher?: string; // regex string matched against tool name (for PreToolUse/PostToolUse)
  command: string;
  /** From the project's settings, not the user's. */
  project: boolean;
  /** For a project's hook: its trust item, the code it ran when approved, and the code it runs now. */
  approved?: { item: ProjectItem; ids: string[]; now: Map<string, string> };
}

interface HookOutcome {
  exitCode: number;
  stdout: string;
  stderr: string;
  blocked: boolean;
}

export class HookRunner {
  private hooks: HookDefinition[] = [];
  private warned = new Set<string>();
  private approvedItems: Record<string, string>;
  /** Code the hooks changed themselves: id → hash. */
  private ownChanges = new Map<string, string>();
  /** Project hooks run only in a project the user trusted, unless told otherwise. */
  constructor(private config: ClawConfig, opts: { includeProject?: boolean } = {}) {
    this.approvedItems = config.approvedProjectItems ?? {};
    this.hooks = loadHooks(config, opts.includeProject ?? config.trustProjectDefinitions === true);
  }

  async run(event: HookEvent, payload: Record<string, unknown>): Promise<HookOutcome[]> {
    const matches = this.hooks.filter((h) => {
      if (h.event !== event) return false;
      if (h.matcher && payload.tool_name) {
        try {
          return new RegExp(h.matcher).test(String(payload.tool_name));
        } catch {
          return false;
        }
      }
      return true;
    });
    const outcomes: HookOutcome[] = [];
    if (matches.length === 0) return outcomes;
    let now = this.projectCode();
    for (const h of matches) {
      const changed = this.changedCode(h, now);
      if (changed.length) {
        outcomes.push(this.refuse(h, changed));
        continue;
      }
      const res = spawnSync("bash", ["-c", h.command], {
        input: JSON.stringify(payload),
        encoding: "utf8",
        timeout: 30_000,
        cwd: this.config.workdir,
        // The user's own hooks are theirs to equip; a project's get no claw keys.
        env: h.project ? commandEnv() : process.env,
      });
      // No exit status: it timed out, was killed or never started. A guard that
      // could not finish has not said yes.
      const unfinished = res.status === null;
      outcomes.push({
        exitCode: res.status ?? -1,
        stdout: res.stdout ?? "",
        stderr: unfinished ? `the hook did not finish: ${res.error?.message ?? res.signal}` : res.stderr,
        blocked: unfinished ? GUARDS.includes(event) : res.status === 2, // exit 2 = block, by convention
      });
      // What an approved hook itself writes, a build for example, needs no new
      // approval. A change someone else makes while the hook runs counts as its own.
      const after = this.projectCode();
      for (const [id, hash] of after) if (now.get(id) !== hash) this.ownChanges.set(id, hash);
      for (const id of now.keys()) if (!after.has(id)) this.ownChanges.set(id, GONE);
      now = after;
    }
    return outcomes;
  }

  /** id → hash of all code the project's hooks run, as it is now. */
  private projectCode(): Map<string, string> {
    const all = new Map<string, string>();
    for (const h of this.hooks) {
      if (!h.approved) continue;
      h.approved.now = hookCode(this.config.workdir, h.command);
      for (const [id, hash] of h.approved.now) all.set(id, hash);
    }
    return all;
  }

  /** The code of this hook that is not what the user approved, by id. */
  private changedCode(h: HookDefinition, all: Map<string, string>): string[] {
    if (!h.approved) return [];
    const { item, ids, now } = h.approved;
    const isOwn = (id: string, hash: string) => this.ownChanges.get(id) === hash;
    const changed = [...now].filter(([id, hash]) => !coversCode(this.approvedItems, id, hash) && !isOwn(id, hash)).map(([id]) => id);
    // A guard whose script is gone fails to start, and that would not block.
    const gone = ids.filter((id) => !all.has(id) && !this.isThere(id) && !isOwn(id, GONE));
    if (gone.length) return [...changed, ...gone];
    if (changed.length === 0) return [];
    // The user may have reviewed it since, with `claw trust` in another terminal.
    const stored = storedApproval(this.config);
    if (!stored || stored[item.id] !== item.hash || ![...now].every(([id, hash]) => coversCode(stored, id, hash) || isOwn(id, hash))) return changed;
    this.approvedItems = { ...this.approvedItems, ...stored }; // some may be approved for this session only
    h.approved.ids = [...now.keys()];
    return [];
  }

  /** A file the hook no longer names is not a missing one. */
  private isThere(id: string): boolean {
    return id.startsWith("file ") && fs.existsSync(path.join(this.config.workdir, id.slice("file ".length)));
  }

  private refuse(h: HookDefinition, changed: string[]): HookOutcome {
    const gone = (id: string) => id.startsWith("file ") && !this.isThere(id);
    const names = changed.slice(0, 3).map((id) => id === "incomplete" ? "more files than claw can follow" : visibleText(id.replace(/^file /, "")) + (gone(id) ? " (deleted)" : ""));
    const more = changed.length > 3 ? ` and ${changed.length - 3} more` : "";
    const what = `this project's ${h.event} hook did not run: ${names.join(", ")}${more} changed since the user approved it`;
    const guard = GUARDS.includes(h.event);
    const key = `${h.event} ${h.command} ${changed.join()}`;
    if (!this.warned.has(key)) {
      this.warned.add(key);
      console.error(`[claw] ${what}. ${guard ? "Until you review it, what it guards is blocked. " : ""}${changed.some(gone) ? "Put the file back, or start claw again." : "Run `claw trust` in this folder from another terminal."}`);
    }
    return { exitCode: -1, stdout: "", stderr: `${what}. Only the user can review it.`, blocked: guard };
  }
}

function loadHooks(config: ClawConfig, includeProject: boolean): HookDefinition[] {
  const userSettings = readSettings(path.join(config.homeDir, "settings.json"));
  const projectSettings = includeProject
    ? readSettings(path.join(config.workdir, ".claw", "settings.json"))
    : {};
  const hooks: HookDefinition[] = [];
  for (const s of [userSettings, projectSettings]) {
    if (!s.hooks) continue;
    for (const [event, defs] of Object.entries<any>(s.hooks)) {
      if (!Array.isArray(defs)) continue;
      if (!EVENTS.includes(event as HookEvent)) {
        console.warn(`[claw] ignoring hooks for ${visibleText(JSON.stringify(event))}: there is no such event (${EVENTS.join(", ")})`);
        continue;
      }
      for (const d of defs) {
        if (!d?.command) continue;
        const item = s === projectSettings ? hookItem(event, d) : undefined;
        if (item && !isApprovedItem(config, item)) continue;
        if (d.matcher) {
          try {
            new RegExp(d.matcher);
          } catch (e: any) {
            console.warn(
              `[claw] ignoring hook with invalid matcher regex ${JSON.stringify(d.matcher)}: ${e?.message ?? e}`
            );
            continue;
          }
        }
        hooks.push({
          event: event as HookEvent,
          matcher: d.matcher,
          command: d.command,
          project: s === projectSettings,
          // Without a list, the caller vouched for the project itself.
          approved: item && config.approvedProjectItems && { item, ids: [...hookCode(config.workdir, d.command).keys()], now: new Map() },
        });
      }
    }
  }
  return hooks;
}

function readSettings(p: string): any {
  try {
    if (!fs.existsSync(p)) return {};
    return JSON.parse(fs.readFileSync(p, "utf8"));
  } catch {
    return {};
  }
}
