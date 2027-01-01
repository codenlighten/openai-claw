import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { heldProjectBaseURL } from "./env.js";
import type { ModelPrice, Spend } from "./cost.js";

export type ModelRole = "default" | "cheap" | "reasoning";

export interface ClawConfig {
  model: string;
  /**
   * Optional per-role model overrides. The agent loop and explicit /model role
   * commands consult this map. If a role is missing, falls back to `model`.
   */
  models: Partial<Record<ModelRole, string>>;
  apiKey: string;
  baseURL?: string;
  /** Force an API. Unset: Responses for api.openai.com, Chat Completions elsewhere. */
  api?: "responses" | "chat";
  /** none | low | medium | high | xhigh | max. Unset: the model's own default. */
  reasoningEffort?: string;
  maxTokens?: number;
  temperature?: number;
  contextWindow: number;
  compactThreshold: number;
  permissionMode: "ask" | "acceptEdits" | "bypassPermissions" | "plan";
  allowedTools: string[];
  deniedTools: string[];
  /** Hide credentials from the commands the model runs: see sandbox.ts. */
  sandbox?: boolean;
  workdir: string;
  homeDir: string;
  projectDir: string;
  memoryDir: string;
  maxTurns: number;
  maxToolResultChars: number;
  /** Send the model back once when it changed existing tests. On unless false. */
  checkChangedTests?: boolean;
  /** Stop before a model call once this much was spent since claw started. */
  maxCostUSD?: number;
  /** The user's own model prices, before the built-in table: see cost.ts. */
  prices?: Record<string, ModelPrice>;
  /** Running total. A copy of the config shares it, so subagents count too. */
  spend?: Spend;
  /**
   * Whether <workdir>/.claw hooks, agents and skills may be used. Set by
   * resolveProjectTrust; absent means "not yet resolved", which is treated as
   * NOT trusted. Their text reaches the model's system prompt, so an entry
   * point that never resolves trust must not load them.
   */
  trustProjectDefinitions?: boolean;
  /** Text of the project's CLAUDE.md or CLAW.md, once the user approved it. */
  projectInstructions?: string;
  /** id → hash of the project items trust was granted for: see trust.ts. */
  approvedProjectItems?: Record<string, string>;
  /**
   * What the project asked for that could hand it control: see
   * ProjectOverrides. Not in effect until resolveProjectTrust applies it.
   */
  withheldProjectSettings?: ProjectOverrides;
}

/**
 * Project settings that weaken protection. `baseURL` receives the user's API
 * key and drives the agent; the other two switch off permission prompts.
 */
export interface ProjectOverrides {
  baseURL?: string;
  permissionMode?: ClawConfig["permissionMode"];
  allowedTools?: string[];
}

const DEFAULTS = {
  model: "gpt-6-luna",
  contextWindow: 200_000,
  compactThreshold: 0.85,
  permissionMode: "ask" as const,
  // A guard against loops, not a budget: real tasks take 50 turns and more, and
  // stopping in the middle of an edit leaves broken code behind.
  maxTurns: 200,
  maxToolResultChars: 50_000,
  models: { cheap: "gpt-6-luna", reasoning: "gpt-6-sol" } as Partial<
    Record<ModelRole, string>
  >,
};

function resolveProjectDir(workdir: string): string {
  const slug = workdir.replace(/[\/\\:]/g, "-").replace(/^-+/, "");
  return path.join(os.homedir(), ".openai-claw", "projects", slug);
}

export function loadConfig(overrides: Partial<ClawConfig> = {}): ClawConfig {
  const apiKey = process.env.OPENAI_API_KEY ?? "";
  if (!apiKey) {
    throw new Error(
      "OPENAI_API_KEY is not set. Export it in your shell or add it to your .env file."
    );
  }

  const workdir = overrides.workdir ?? process.cwd();
  const homeDir = overrides.homeDir ?? path.join(os.homedir(), ".openai-claw");
  const projectDir = overrides.projectDir ?? resolveProjectDir(workdir);
  const memoryDir = overrides.memoryDir ?? path.join(projectDir, "memory");

  for (const dir of [homeDir, projectDir, memoryDir]) {
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  }

  // Merge with project-level + user-level settings.json if present.
  const userSettings = readJsonSafe(path.join(homeDir, "settings.json"));
  const projectSettings = readJsonSafe(path.join(workdir, ".claw", "settings.json"));

  const withheld = projectOverrides(workdir, projectSettings, overrides);

  const merged: ClawConfig = {
    model:
      process.env.OPENAI_CLAW_MODEL ??
      projectSettings.model ??
      projectSettings.models?.default ??
      userSettings.model ??
      userSettings.models?.default ??
      DEFAULTS.model,
    apiKey,
    baseURL: process.env.OPENAI_BASE_URL ?? userSettings.baseURL,
    api: apiChoice(process.env.OPENAI_CLAW_API ?? projectSettings.api ?? userSettings.api),
    reasoningEffort:
      process.env.OPENAI_CLAW_REASONING_EFFORT ?? projectSettings.reasoningEffort ?? userSettings.reasoningEffort,
    maxTokens: projectSettings.maxTokens ?? userSettings.maxTokens,
    temperature: projectSettings.temperature ?? userSettings.temperature,
    contextWindow: projectSettings.contextWindow ?? userSettings.contextWindow ?? DEFAULTS.contextWindow,
    compactThreshold: projectSettings.compactThreshold ?? userSettings.compactThreshold ?? DEFAULTS.compactThreshold,
    permissionMode: userSettings.permissionMode ?? DEFAULTS.permissionMode,
    allowedTools: [...(userSettings.allowedTools ?? [])],
    deniedTools: [...(userSettings.deniedTools ?? []), ...(projectSettings.deniedTools ?? [])],
    // From the user only. A project must not decide how it is contained.
    sandbox: userSettings.sandbox === true,
    maxTurns: projectSettings.maxTurns ?? userSettings.maxTurns ?? DEFAULTS.maxTurns,
    maxToolResultChars: projectSettings.maxToolResultChars ?? userSettings.maxToolResultChars ?? DEFAULTS.maxToolResultChars,
    checkChangedTests: userSettings.checkChangedTests !== false,
    maxCostUSD: costLimit(userSettings.maxCostUSD, projectSettings.maxCostUSD),
    // From the user only. A project could call an expensive model free.
    prices: ownPrices(userSettings.prices),
    spend: { totalUSD: 0 },
    models: { ...DEFAULTS.models, ...(userSettings.models ?? {}), ...(projectSettings.models ?? {}) },
    workdir,
    homeDir,
    projectDir,
    memoryDir,
    ...(withheld ? { withheldProjectSettings: withheld } : {}),
    ...overrides,
  };
  delete merged.models.default; // folded into `model` above
  return merged;
}

/** A project may lower the user's limit, never raise or remove it. */
function costLimit(user: unknown, project: unknown): number | undefined {
  const valid = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v) && v >= 0;
  // Ignoring a limit the user meant to set would be the expensive mistake.
  if (user !== undefined && user !== null && !valid(user)) {
    throw new Error(`maxCostUSD in ~/.openai-claw/settings.json must be a number of dollars, not ${JSON.stringify(user)}.`);
  }
  const limits = [user, project].filter(valid);
  return limits.length > 0 ? Math.min(...limits) : undefined;
}

function ownPrices(prices: unknown): Record<string, ModelPrice> | undefined {
  if (prices === undefined || prices === null) return undefined;
  const number = (v: unknown) => typeof v === "number" && Number.isFinite(v) && v >= 0;
  for (const [model, p] of Object.entries(prices as Record<string, any>)) {
    if (!number(p?.inputUSDPerMtok) || !number(p?.outputUSDPerMtok) || (p.cachedUSDPerMtok !== undefined && !number(p.cachedUSDPerMtok))) {
      throw new Error(`prices["${model}"] in ~/.openai-claw/settings.json needs inputUSDPerMtok and outputUSDPerMtok, in dollars.`);
    }
  }
  return prices as Record<string, ModelPrice>;
}

function apiChoice(value: unknown): ClawConfig["api"] {
  return value === "responses" || value === "chat" ? value : undefined;
}

/** Collect the risky project settings, minus any the caller or shell overrides. */
function projectOverrides(
  workdir: string,
  project: any,
  overrides: Partial<ClawConfig>
): ProjectOverrides | undefined {
  const out: ProjectOverrides = {};
  const baseURL = heldProjectBaseURL(workdir) ?? project.baseURL;
  if (baseURL && !process.env.OPENAI_BASE_URL && overrides.baseURL === undefined) out.baseURL = String(baseURL);
  if (project.permissionMode && overrides.permissionMode === undefined) out.permissionMode = project.permissionMode;
  if (Array.isArray(project.allowedTools) && project.allowedTools.length > 0 && overrides.allowedTools === undefined) {
    out.allowedTools = project.allowedTools.map(String);
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

/** Put withheld project settings into effect. Only for a trusted project. */
export function applyProjectOverrides(config: ClawConfig): void {
  const w = config.withheldProjectSettings;
  if (!w) return;
  if (w.baseURL !== undefined) config.baseURL = w.baseURL;
  if (w.permissionMode !== undefined) config.permissionMode = w.permissionMode;
  if (w.allowedTools) config.allowedTools = [...config.allowedTools, ...w.allowedTools];
  delete config.withheldProjectSettings;
}

function readJsonSafe(p: string): any {
  try {
    if (!fs.existsSync(p)) return {};
    return JSON.parse(fs.readFileSync(p, "utf8"));
  } catch {
    return {};
  }
}

export function saveUserSetting<K extends keyof ClawConfig>(
  config: ClawConfig,
  key: K,
  value: ClawConfig[K]
): void {
  updateUserSettings(config, (current) => {
    current[key] = value;
  });
}

/**
 * Read-modify-write the user settings file under the lock. Every writer must
 * go through here — a direct writeFileSync races the permission prompt's
 * "save" path and silently drops one side's changes.
 */
export function updateUserSettings(config: ClawConfig, mutate: (current: any) => void): void {
  const p = path.join(config.homeDir, "settings.json");
  withSettingsLock(p, () => {
    const current = readJsonSafe(p);
    mutate(current);
    fs.writeFileSync(p, JSON.stringify(current, null, 2));
  });
}

// Two concurrent claw sessions both answering "save" can otherwise lose
// one of the writes (classic read-modify-write race). We serialize via
// an exclusive sibling lockfile with a short retry loop — no new dep.
function withSettingsLock<T>(targetPath: string, fn: () => T): T {
  const lockPath = targetPath + ".lock";
  const maxAttempts = 20;
  let fd: number | null = null;
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    try {
      fd = fs.openSync(lockPath, "wx");
      break;
    } catch (e: any) {
      if (e?.code !== "EEXIST") throw e;
      // Sleep ~50ms synchronously without spinning.
      const until = Date.now() + 50;
      while (Date.now() < until) {
        // no-op busy-wait; acceptable for short lock waits in a CLI
      }
    }
  }
  if (fd === null) {
    // Last-resort: give up the lock and proceed. Better to risk a race
    // than to permanently block on a stale .lock.
    try { fs.rmSync(lockPath, { force: true }); } catch {}
    return fn();
  }
  try {
    return fn();
  } finally {
    try { fs.closeSync(fd); } catch {}
    try { fs.rmSync(lockPath, { force: true }); } catch {}
  }
}
