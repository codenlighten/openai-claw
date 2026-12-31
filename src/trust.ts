import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";
import chalk from "chalk";
import type { ClawConfig, ProjectOverrides } from "./config.js";
import { applyProjectOverrides, saveUserSetting } from "./config.js";

interface UserSettings {
  trustedProjects?: string[];
  [k: string]: unknown;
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

export function isProjectTrusted(config: ClawConfig): boolean {
  const s = readUserSettings(config);
  const list = Array.isArray(s.trustedProjects) ? s.trustedProjects : [];
  const here = path.resolve(config.workdir);
  return list.some((p) => path.resolve(p) === here);
}

export function markProjectTrusted(config: ClawConfig): void {
  const s = readUserSettings(config);
  const list = Array.isArray(s.trustedProjects) ? s.trustedProjects.slice() : [];
  const here = path.resolve(config.workdir);
  if (!list.some((p) => path.resolve(p) === here)) list.push(here);
  // saveUserSetting types its value as ClawConfig[K], which doesn't include
  // trustedProjects. Cast through any — the underlying store is plain JSON.
  saveUserSetting(config, "trustedProjects" as any, list as any);
}

export type TrustAnswer = "yes" | "once" | "no";

export type TrustPrompter = (req: {
  workdir: string;
  hooks: number;
  mcpServers: number;
  definitions: number;
  /** Settings the project wants that weaken protection. */
  overrides?: ProjectOverrides;
}) => Promise<TrustAnswer>;

/** One line per risky setting, with control characters made visible. */
function describeOverrides(o: ProjectOverrides | undefined): string[] {
  if (!o) return [];
  const show = (v: unknown) => JSON.stringify(v).replace(/[^\x20-\x7e]/g, "?");
  const lines: string[] = [];
  if (o.baseURL !== undefined) lines.push(`send your API key and conversation to ${show(o.baseURL)}`);
  if (o.permissionMode !== undefined) lines.push(`set the permission mode to ${show(o.permissionMode)}`);
  if (o.allowedTools) lines.push(`run without asking: ${show(o.allowedTools)}`);
  return lines;
}

export const defaultTrustPrompter: TrustPrompter = ({ workdir, hooks, mcpServers, definitions, overrides }) => {
  return new Promise((resolve) => {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    const counts: string[] = [];
    if (hooks > 0) counts.push(`${hooks} hook(s)`);
    if (mcpServers > 0) counts.push(`${mcpServers} MCP server(s)`);
    if (definitions > 0) counts.push(`${definitions} agent/skill definition(s)`);
    const wants = describeOverrides(overrides);
    process.stdout.write(
      "\n" +
        (counts.length > 0
          ? chalk.yellow("⚠  This project's .claw/ directory defines " + counts.join(", ") + ".") + "\n"
          : "") +
        (wants.length > 0
          ? chalk.yellow("⚠  This project's settings ask to:") +
            "\n" +
            wants.map((w) => chalk.yellow(`     - ${w}`) + "\n").join("")
          : "") +
        chalk.yellow("   Hooks run arbitrary shell commands. MCP servers run arbitrary subprocesses.") +
        "\n" +
        chalk.yellow("   Agent and skill definitions are injected into the model's system prompt.") +
        "\n" +
        chalk.yellow(`   Allow them in ${workdir}? `) +
        chalk.dim("[y]es (remember) / [N]o / [o]nce: ")
    );
    rl.question("", (answer) => {
      rl.close();
      const a = answer.trim().toLowerCase();
      if (a === "y" || a === "yes") return resolve("yes");
      if (a === "o" || a === "once") return resolve("once");
      resolve("no");
    });
  });
};

export interface ProjectTrustOutcome {
  trustHooks: boolean;
  trustMcp: boolean;
  /** Whether <workdir>/.claw/agents and .claw/skills may be loaded. */
  trustDefinitions: boolean;
}

/** Count project-supplied agent and skill definitions. */
export function countProjectDefinitions(workdir: string): number {
  let n = 0;
  const agentsDir = path.join(workdir, ".claw", "agents");
  try {
    n += fs.readdirSync(agentsDir).filter((f) => f.endsWith(".md")).length;
  } catch {}
  const skillsDir = path.join(workdir, ".claw", "skills");
  try {
    for (const entry of fs.readdirSync(skillsDir)) {
      if (fs.existsSync(path.join(skillsDir, entry, "SKILL.md"))) n++;
    }
  } catch {}
  return n;
}

/**
 * Read the project's settings file and, if it defines hooks or MCP servers,
 * or asks to change the endpoint or permissions, confirm with the user before honoring them. Persists "yes" answers in the
 * user-level settings so subsequent runs are silent.
 *
 * Non-interactive callers (no TTY) get a hard deny with a stderr warning.
 */
export async function resolveProjectTrust(
  config: ClawConfig,
  opts: { interactive: boolean; prompter?: TrustPrompter } = { interactive: true }
): Promise<ProjectTrustOutcome> {
  const projSettingsPath = path.join(config.workdir, ".claw", "settings.json");
  let projSettings: any = {};
  try {
    if (fs.existsSync(projSettingsPath)) {
      projSettings = JSON.parse(fs.readFileSync(projSettingsPath, "utf8"));
    }
  } catch (e: any) {
    // Fail closed. This is currently equivalent to failing open — every other
    // reader of this file also parses it and gets nothing — but a trust gate
    // whose error path grants trust is one parser change away from a hole.
    console.error(
      chalk.yellow(
        `[claw] ${projSettingsPath} is not valid JSON (${e?.message ?? e}); ignoring project-level hooks and MCP servers.`
      )
    );
    return DENY;
  }

  const hookCount = countHooks(projSettings.hooks);
  const mcpCount = Object.keys(projSettings.mcpServers ?? {}).length;
  const defCount = countProjectDefinitions(config.workdir);
  const overrides = config.withheldProjectSettings;
  if (hookCount === 0 && mcpCount === 0 && defCount === 0 && !overrides) {
    return ALLOW;
  }

  const allow = (): ProjectTrustOutcome => {
    applyProjectOverrides(config);
    return ALLOW;
  };

  if (isProjectTrusted(config)) {
    return allow();
  }

  if (!opts.interactive) {
    console.error(
      chalk.yellow(
        `[claw] ${path.resolve(config.workdir)} defines ${hookCount} hook(s), ${mcpCount} MCP server(s) and ${defCount} agent/skill definition(s)${describeOverrides(overrides).map((l) => `, and asks to ${l}`).join("")}; skipping (non-interactive run). Run interactively and answer [y] to trust this project.`
      )
    );
    return DENY;
  }

  const answer = await (opts.prompter ?? defaultTrustPrompter)({
    workdir: path.resolve(config.workdir),
    hooks: hookCount,
    mcpServers: mcpCount,
    definitions: defCount,
    overrides,
  });
  if (answer === "yes") {
    markProjectTrusted(config);
    return allow();
  }
  if (answer === "once") {
    return allow();
  }
  console.error(
    chalk.yellow(`[claw] skipping project-level hooks, MCP servers, agent/skill definitions and permission or endpoint settings for this session.`)
  );
  return DENY;
}

const ALLOW: ProjectTrustOutcome = { trustHooks: true, trustMcp: true, trustDefinitions: true };
const DENY: ProjectTrustOutcome = { trustHooks: false, trustMcp: false, trustDefinitions: false };

function countHooks(hooks: unknown): number {
  if (!hooks || typeof hooks !== "object") return 0;
  let n = 0;
  for (const v of Object.values(hooks as Record<string, unknown>)) {
    if (Array.isArray(v)) n += v.length;
  }
  return n;
}
