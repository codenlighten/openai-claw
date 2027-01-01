import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";
import chalk from "chalk";
import type { ClawConfig } from "./config.js";
import { applyProjectOverrides, updateUserSettings } from "./config.js";
import { visibleText } from "./permissions/index.js";
import { listProjectItems, projectFileId, projectInstructions, readProjectFile, type ProjectItem } from "./project-items.js";

/** id → hash of every item the user approved for one project. */
type ApprovedItems = Record<string, string>;

interface UserSettings {
  /** claw 0.8.0 and earlier: trusted by path alone, whatever the content. */
  trustedProjects?: string[];
  projectTrust?: Record<string, ApprovedItems>;
}

function readUserSettings(config: ClawConfig): UserSettings {
  const p = path.join(config.homeDir, "settings.json");
  try {
    if (!fs.existsSync(p)) return {};
    return JSON.parse(fs.readFileSync(p, "utf8")) as UserSettings;
  } catch {
    return {};
  }
}

/** What the user settings say is approved for this project at this moment. */
export const storedApproval = (config: ClawConfig) => approvedItems(config);

function approvedItems(config: ClawConfig): ApprovedItems | undefined {
  const all = readUserSettings(config).projectTrust;
  const here = path.resolve(config.workdir);
  return all && Object.hasOwn(all, here) ? all[here] : undefined;
}

function trustedByPathOnly(config: ClawConfig): boolean {
  const list = readUserSettings(config).trustedProjects;
  const here = path.resolve(config.workdir);
  return Array.isArray(list) && list.some((p) => path.resolve(p) === here);
}

const isApproved = (item: ProjectItem, approved: ApprovedItems | undefined) =>
  !!approved && Object.hasOwn(approved, item.id) && approved[item.id] === item.hash;

/** Remember exactly these items for this project, replacing what was there. */
export function approveProject(config: ClawConfig, items: ProjectItem[]): void {
  const here = path.resolve(config.workdir);
  updateUserSettings(config, (current: UserSettings) => {
    current.projectTrust = {
      ...current.projectTrust,
      [here]: Object.fromEntries(items.map((i) => [i.id, i.hash])),
    };
    dropPathTrust(current, here);
  });
}

/** Approve instructions claw itself just wrote for the user (/init), and only those. */
export function approveInstructions(config: ClawConfig, written: string): boolean {
  const now = projectInstructions(config.workdir);
  if (!now || now.text !== written) return false;
  const here = path.resolve(config.workdir);
  updateUserSettings(config, (current: UserSettings) => {
    const known = current.projectTrust?.[here];
    current.projectTrust = { ...current.projectTrust, [here]: { ...known, [now.item.id]: now.item.hash } };
  });
  config.projectInstructions = now.text;
  return true;
}

export function forgetProject(config: ClawConfig): void {
  const here = path.resolve(config.workdir);
  updateUserSettings(config, (current: UserSettings) => {
    if (current.projectTrust) delete current.projectTrust[here];
    dropPathTrust(current, here);
  });
  config.approvedProjectItems = {};
  config.projectInstructions = undefined;
}

function dropPathTrust(current: UserSettings, here: string): void {
  if (Array.isArray(current.trustedProjects)) {
    current.trustedProjects = current.trustedProjects.filter((p) => path.resolve(p) !== here);
  }
}

export type TrustAnswer = "yes" | "once" | "no";

export interface TrustRequest {
  workdir: string;
  /** Items not approved yet, or changed since. */
  items: (ProjectItem & { changed: boolean })[];
  /** Items approved before and unchanged. */
  alreadyApproved: number;
  /** An older claw trusted this folder without recording what was in it. */
  trustedByPathOnly: boolean;
}

export type TrustPrompter = (req: TrustRequest) => Promise<TrustAnswer>;

const MAX_SHOWN = 40;
const MAX_LABEL = 500;

/** One line per item. Control characters are shown, and anything cut is counted. */
export function describeItems(items: TrustRequest["items"]): string[] {
  // Leave out only plain files, never a command or a setting.
  const shown = items.filter((i, n) => n < MAX_SHOWN || !i.id.startsWith("file "));
  const lines = shown.map((i) => {
    const text = visibleText(i.label).replace(/\n/g, "\\n");
    const cut = text.length - MAX_LABEL;
    return `${i.changed ? "[changed] " : ""}${cut > 0 ? `${text.slice(0, MAX_LABEL)}… (${cut} more characters)` : text}`;
  });
  const hidden = items.filter((i) => !shown.includes(i));
  if (hidden.length) lines.push(`… and ${hidden.length} more files, such as ${visibleText(hidden[0].id.slice("file ".length)).slice(0, 200)}. Look at them before you answer.`);
  return lines;
}

export const defaultTrustPrompter: TrustPrompter = (req) => {
  return new Promise((resolve) => {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    const why = req.alreadyApproved
      ? "This project changed since you approved it. It now also asks to:"
      : req.trustedByPathOnly
        ? "You trusted this folder before. claw now remembers what you approve, so please check it once. It asks to:"
        : "This project asks to:";
    process.stdout.write(
      "\n" +
        chalk.yellow(`⚠  ${why}`) +
        "\n" +
        describeItems(req.items)
          .map((l) => chalk.yellow(`     - ${l}`) + "\n")
          .join("") +
        chalk.yellow("   Hooks and MCP servers run commands on your machine. Instructions, agents and skills steer the model.") +
        "\n" +
        chalk.yellow(`   Allow this in ${visibleText(req.workdir)}? `) +
        chalk.dim("[y]es (remember until it changes) / [N]o / [o]nce: ")
    );
    let answered: TrustAnswer = "no";
    rl.once("close", () => resolve(answered));
    rl.question("", (answer) => {
      const a = answer.trim().toLowerCase();
      if (a === "y" || a === "yes") answered = "yes";
      else if (a === "o" || a === "once") answered = "once";
      rl.close();
    });
  });
};

export interface ProjectTrustOutcome {
  trustHooks: boolean;
  trustMcp: boolean;
  /** Whether <workdir>/.claw/agents and .claw/skills may be loaded. */
  trustDefinitions: boolean;
}

const ALLOW: ProjectTrustOutcome = { trustHooks: true, trustMcp: true, trustDefinitions: true };
const DENY: ProjectTrustOutcome = { trustHooks: false, trustMcp: false, trustDefinitions: false };

/** The project's settings, or an error message when the file can't be used. */
function readProjectSettings(workdir: string): { settings: any } | { error: string } {
  const file = path.join(workdir, ".claw", "settings.json");
  try {
    if (!fs.existsSync(file)) return { settings: {} };
    return { settings: JSON.parse(fs.readFileSync(file, "utf8")) };
  } catch (e: any) {
    return { error: `${file} is not valid JSON (${e?.message ?? e})` };
  }
}

/**
 * Ask before honoring anything in the project that can run commands, instruct
 * the model, redirect the API key or loosen permissions. "yes" is remembered
 * for exactly what was shown; a later change asks again.
 *
 * Non-interactive callers (no TTY) get a hard deny with a stderr warning.
 */
export async function resolveProjectTrust(
  config: ClawConfig,
  opts: { interactive: boolean; prompter?: TrustPrompter } = { interactive: true }
): Promise<ProjectTrustOutcome> {
  // Whatever an earlier pass allowed does not outlive this one.
  config.approvedProjectItems = {};
  config.projectInstructions = undefined;
  config.trustProjectDefinitions = false;

  const read = readProjectSettings(config.workdir);
  if ("error" in read) {
    // Fail closed: a trust gate must not grant trust on its own error path.
    // Instructions approved earlier have nothing to do with the broken file.
    console.error(chalk.yellow(`[claw] ${read.error}; ignoring project-level settings.`));
    const known = projectInstructions(config.workdir);
    if (known && isApproved(known.item, approvedItems(config))) config.projectInstructions = known.text;
    return DENY;
  }

  const settingItems = listProjectItems(config.workdir, read.settings, config.withheldProjectSettings);
  const instructions = projectInstructions(config.workdir);
  const items = instructions ? [...settingItems, instructions.item] : settingItems;
  const approved = approvedItems(config);

  // Put into effect what may be used: everything, or what was approved earlier.
  // Settings stand or fall together. Instructions stand alone: they change
  // often, and should not take an approved hook down with them.
  const settle = (granted: boolean): ProjectTrustOutcome => {
    const usable = granted ? items : items.filter((i) => isApproved(i, approved));
    config.approvedProjectItems = Object.fromEntries(usable.map((i) => [i.id, i.hash]));
    config.projectInstructions = instructions && usable.includes(instructions.item) ? instructions.text : undefined;
    if (!settingItems.every((i) => usable.includes(i))) return DENY;
    applyProjectOverrides(config);
    return ALLOW;
  };

  const open = items
    .filter((i) => !isApproved(i, approved))
    .map((i) => ({ ...i, changed: !!approved && Object.hasOwn(approved, i.id) }));
  if (open.length === 0) return settle(true);
  const settingsOpen = open.some((i) => i.id !== instructions?.item.id);

  const req: TrustRequest = {
    workdir: path.resolve(config.workdir),
    items: open,
    alreadyApproved: items.length - open.length,
    trustedByPathOnly: trustedByPathOnly(config),
  };

  if (!opts.interactive) {
    console.error(
      chalk.yellow(
        `[claw] ${visibleText(req.workdir)} has project settings you have not approved${approved || req.trustedByPathOnly ? " in their current form" : ""}; ${settingsOpen ? "ignoring all of them" : "leaving that out"} (non-interactive run):\n` +
          describeItems(open).map((l) => `  - ${l}\n`).join("") +
          "  To approve them, review the list and run `claw trust` there."
      )
    );
    return settle(false);
  }

  const answer = await (opts.prompter ?? defaultTrustPrompter)(req);
  if (answer !== "no") {
    // What gets loaded next must be what was on screen.
    const now = readProjectSettings(config.workdir);
    const nowInstructions = projectInstructions(config.workdir);
    const shown = Object.fromEntries(items.map((i) => [i.id, i.hash]));
    const same =
      !("error" in now) &&
      [
        ...listProjectItems(config.workdir, now.settings, config.withheldProjectSettings),
        ...(nowInstructions ? [nowInstructions.item] : []),
      ].every((i) => isApproved(i, shown) || i.hash.startsWith("unverifiable:"));
    if (!same) {
      console.error(chalk.yellow("[claw] this project's settings changed while you were deciding; ignoring them. Start again to review them."));
      return DENY;
    }
  }
  if (answer === "yes") approveProject(config, items);
  if (answer !== "no") return settle(true);
  console.error(
    chalk.yellow(
      settingsOpen
        ? "[claw] ignoring this project's hooks, MCP servers, agents, skills and settings, and any instructions you have not approved, for this session."
        : "[claw] leaving this project's instructions out for this session."
    )
  );
  return settle(false);
}

/**
 * A definition file's text, or null when it may not be used. The files are read
 * again during the session, so one that changed after approval (a `git pull`,
 * say) is left out until claw is restarted and asks.
 */
export function readApprovedFile(config: ClawConfig, file: string): string | null {
  if (config.trustProjectDefinitions !== true) return null;
  const read = readProjectFile(file);
  if (!read) return null;
  // Without a list, the caller vouched for the project itself.
  const known = config.approvedProjectItems;
  const item = { id: projectFileId(config.workdir, file), hash: read.hash, label: "" };
  return !known || isApproved(item, known) ? read.content.toString("utf8") : null;
}

/**
 * Is this hook or server the one that was approved? The settings file is read
 * again when they are loaded, which may be later than the trust question.
 */
export function isApprovedItem(config: ClawConfig, item: ProjectItem): boolean {
  return !config.approvedProjectItems || isApproved(item, config.approvedProjectItems);
}

/** The project's `notifications` settings, if they are still the approved ones. */
export function approvedNotifications(config: ClawConfig): any {
  if (config.trustProjectDefinitions !== true) return undefined;
  const read = readProjectSettings(config.workdir);
  if ("error" in read) return undefined;
  const { notifications } = read.settings;
  const known = config.approvedProjectItems;
  const ok = !known || listProjectItems(config.workdir, { notifications })
    .filter((i) => i.id.startsWith("notifications "))
    .every((i) => isApproved(i, known));
  return ok ? notifications : undefined;
}

/**
 * `claw pr` works in a fresh checkout of HEAD, which can differ from the
 * folder that was approved. True when it holds nothing beyond what was.
 */
export function sameProjectItems(config: ClawConfig, otherWorkdir: string): boolean {
  const read = readProjectSettings(otherWorkdir);
  if ("error" in read) return false;
  return listProjectItems(otherWorkdir, read.settings).every((i) => isApproved(i, config.approvedProjectItems));
}

/** `claw trust [--yes|--revoke]`: approve or forget the current project. */
export async function runTrustCommand(config: ClawConfig, args: string[], interactive: boolean): Promise<number> {
  if (args.some((a) => !["--yes", "--revoke"].includes(a))) {
    console.error("usage: claw trust [--yes | --revoke]");
    return 2;
  }
  if (args.includes("--revoke")) {
    forgetProject(config);
    console.log("This project is no longer trusted.");
    return 0;
  }
  let answer: TrustAnswer | undefined;
  const outcome = await resolveProjectTrust(config, {
    interactive: interactive || args.includes("--yes"),
    prompter: async (req) => {
      if (!args.includes("--yes")) return (answer = await defaultTrustPrompter(req));
      for (const line of describeItems(req.items)) console.log(`  - ${line}`);
      return (answer = "yes");
    },
  });
  const instructions = projectInstructions(config.workdir);
  if (!outcome.trustHooks || (instructions && config.projectInstructions === undefined)) return 1;
  console.log(answer ? "Approved." : "Nothing to approve.");
  return 0;
}
