import fs from "node:fs";
import path from "node:path";
import type { ClawConfig } from "./config.js";

/**
 * USD per million tokens. Update as OpenAI changes pricing. A model that is not
 * in the table counts as free, and cannot be used with a cost limit; users add
 * or correct prices with `prices` in their own settings.json.
 */
export interface ModelPrice {
  inputUSDPerMtok: number;
  outputUSDPerMtok: number;
  /** Cached-prompt-token rate. Omitted → half the input rate. */
  cachedUSDPerMtok?: number;
  /** A prompt longer than this many tokens bills at double input and 1.5x output. */
  longPromptTokens?: number;
}

export const MODEL_PRICES: Record<string, ModelPrice> = {
  "gpt-6-luna": { inputUSDPerMtok: 0.1, outputUSDPerMtok: 0.5, cachedUSDPerMtok: 0.01, longPromptTokens: 272_000 },
  "gpt-6-sol": { inputUSDPerMtok: 2.0, outputUSDPerMtok: 10.0, cachedUSDPerMtok: 0.2, longPromptTokens: 272_000 },
  "text-embedding-3-small": { inputUSDPerMtok: 0.02, outputUSDPerMtok: 0 },
  "gpt-4.1-mini": { inputUSDPerMtok: 0.4, outputUSDPerMtok: 1.6, cachedUSDPerMtok: 0.1 },
  // Retired by OpenAI; kept so old cost logs and sessions still price.
  "gpt-5": { inputUSDPerMtok: 1.25, outputUSDPerMtok: 10.0, cachedUSDPerMtok: 0.125 },
  "gpt-5-mini": { inputUSDPerMtok: 0.25, outputUSDPerMtok: 2.0, cachedUSDPerMtok: 0.025 },
  "gpt-5-nano": { inputUSDPerMtok: 0.05, outputUSDPerMtok: 0.4, cachedUSDPerMtok: 0.005 },
  "gpt-4o": { inputUSDPerMtok: 2.5, outputUSDPerMtok: 10.0 },
  "gpt-4o-mini": { inputUSDPerMtok: 0.15, outputUSDPerMtok: 0.6 },
  "o4-mini": { inputUSDPerMtok: 1.1, outputUSDPerMtok: 4.4 },
};

/**
 * The user's own price, then the table. "gpt-5-nano-2025-08-07" is gpt-5-nano,
 * but only a date may follow the name: "gpt-5.5" and "gpt-5-codex" are other
 * models with other prices.
 */
export function priceFor(model: string | undefined, own?: Record<string, ModelPrice>): ModelPrice | undefined {
  if (!model) return undefined;
  const family = model.replace(/-(\d{4}-\d{2}-\d{2}|latest)$/, "");
  for (const table of [own ?? {}, MODEL_PRICES]) {
    for (const name of [model, family]) if (Object.hasOwn(table, name)) return table[name];
  }
  return undefined;
}

/**
 * `prompt_tokens` from the API is inclusive of `cached_tokens`, so the uncached
 * remainder is billed at the input rate and the cached portion at the model's
 * cached rate (defaulting to half input when the table doesn't say).
 */
export function computeCostUSD(
  model: string,
  promptTokens: number,
  completionTokens: number,
  cachedTokens = 0,
  own?: Record<string, ModelPrice>
): number {
  const p = priceFor(model, own);
  if (!p) return 0;
  const long = p.longPromptTokens !== undefined && promptTokens > p.longPromptTokens;
  const [inputFactor, outputFactor] = long ? [2, 1.5] : [1, 1];
  const uncached = Math.max(0, promptTokens - cachedTokens);
  const cachedRate = p.cachedUSDPerMtok ?? p.inputUSDPerMtok * 0.5;
  return (
    ((uncached / 1_000_000) * p.inputUSDPerMtok + (cachedTokens / 1_000_000) * cachedRate) * inputFactor +
    (completionTokens / 1_000_000) * p.outputUSDPerMtok * outputFactor
  );
}

export interface CostLogEntry {
  ts: string;
  model: string;
  role?: string;
  prompt_tokens: number;
  cached_tokens: number;
  completion_tokens: number;
  costUSD: number;
  /** The reply was lost or came without token counts: these are guesses. */
  estimated?: boolean;
}

/** What this claw process has spent so far. Shared by everything that gets a copy of the config. */
export interface Spend {
  totalUSD: number;
}

export const spendOf = (config: ClawConfig): Spend => (config.spend ??= { totalUSD: 0 });

/**
 * Count one model call. Every paid call must end up here: a cost limit is worth
 * no more than the calls it knows about.
 */
export function recordUsage(
  config: ClawConfig,
  model: string,
  usage: { prompt_tokens: number; completion_tokens: number; cached_tokens?: number },
  extra: { role?: string; estimated?: boolean } = {}
): number {
  const { prompt_tokens, completion_tokens, cached_tokens = 0 } = usage;
  const costUSD = computeCostUSD(model, prompt_tokens, completion_tokens, cached_tokens, config.prices);
  spendOf(config).totalUSD += costUSD;
  appendCostLog(config, { model, ...extra, prompt_tokens, cached_tokens, completion_tokens, costUSD });
  return costUSD;
}

/** For a reply that never reported its tokens. About 4 characters make one. */
export function recordEstimate(config: ClawConfig, model: string, sentChars: number, receivedChars: number, role?: string): number {
  const usage = { prompt_tokens: Math.ceil(sentChars / 4), completion_tokens: Math.ceil(receivedChars / 4) };
  return recordUsage(config, model, usage, { role, estimated: true });
}

export const usd = (n: number): string => `$${n.toFixed(n < 1 ? 4 : 2)}`;

/** Throws when no further call may be made. Call it before every paid call. */
export function checkCostLimit(config: ClawConfig, model: string): void {
  const limit = config.maxCostUSD;
  if (limit === undefined) return;
  if (!priceFor(model, config.prices)) {
    throw new Error(`the cost limit cannot be kept: claw knows no price for ${model}. Add it under "prices" in ~/.openai-claw/settings.json.`);
  }
  const spent = spendOf(config).totalUSD;
  // Ten times $0.20 is a hair less than $2.
  if (spent >= limit - 1e-9) {
    throw new Error(`cost limit reached: ${usd(spent)} spent, the limit is ${usd(limit)}. Raise it with /budget, --max-cost or maxCostUSD in settings.json.`);
  }
}

function costLogFile(config: ClawConfig): string {
  return path.join(config.projectDir, "cost.log");
}

let costLogWarned = false;
export function appendCostLog(config: ClawConfig, entry: Omit<CostLogEntry, "ts">): void {
  try {
    const full: CostLogEntry = { ts: new Date().toISOString(), ...entry };
    fs.appendFileSync(costLogFile(config), JSON.stringify(full) + "\n");
  } catch (e: any) {
    // logging is never allowed to crash the agent, but a one-shot warning
    // makes silent breakage of /cost diagnosable.
    if (!costLogWarned) {
      costLogWarned = true;
      console.error(`[claw] cost log write failed (further errors silenced): ${e?.message ?? e}`);
    }
  }
}

/** Test-only: reset the once-per-process warning latch. */
export function _resetCostLogWarned(): void {
  costLogWarned = false;
}

export function readCostLog(config: ClawConfig): CostLogEntry[] {
  try {
    const file = costLogFile(config);
    if (!fs.existsSync(file)) return [];
    const lines = fs.readFileSync(file, "utf8").split("\n").filter(Boolean);
    return lines
      .map((l) => {
        try {
          return JSON.parse(l) as CostLogEntry;
        } catch {
          return null;
        }
      })
      .filter((x): x is CostLogEntry => !!x);
  } catch {
    return [];
  }
}

/** Group cost entries by ISO date (YYYY-MM-DD). */
export function costByDay(entries: CostLogEntry[]): Array<{ date: string; costUSD: number; tokens: number; turns: number }> {
  const byDay = new Map<string, { costUSD: number; tokens: number; turns: number }>();
  for (const e of entries) {
    const d = e.ts.slice(0, 10);
    const slot = byDay.get(d) ?? { costUSD: 0, tokens: 0, turns: 0 };
    slot.costUSD += e.costUSD;
    slot.tokens += e.prompt_tokens + e.completion_tokens;
    slot.turns += 1;
    byDay.set(d, slot);
  }
  return Array.from(byDay.entries())
    .map(([date, v]) => ({ date, ...v }))
    .sort((a, b) => (a.date < b.date ? 1 : -1));
}

/** Group cost entries by model id. */
export function costByModel(entries: CostLogEntry[]): Array<{ model: string; costUSD: number; tokens: number; turns: number }> {
  const byModel = new Map<string, { costUSD: number; tokens: number; turns: number }>();
  for (const e of entries) {
    const slot = byModel.get(e.model) ?? { costUSD: 0, tokens: 0, turns: 0 };
    slot.costUSD += e.costUSD;
    slot.tokens += e.prompt_tokens + e.completion_tokens;
    slot.turns += 1;
    byModel.set(e.model, slot);
  }
  return Array.from(byModel.entries())
    .map(([model, v]) => ({ model, ...v }))
    .sort((a, b) => b.costUSD - a.costUSD);
}
