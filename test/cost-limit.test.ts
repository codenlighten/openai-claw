import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import http from "node:http";
import type { AddressInfo } from "node:net";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Agent, type AgentEvent } from "../src/agent.js";
import { OpenAIClient } from "../src/client.js";
import { loadConfig, type ClawConfig } from "../src/config.js";
import { checkCostLimit, computeCostUSD, priceFor, readCostLog, spendOf } from "../src/cost.js";
import { compactIfNeeded } from "../src/memory/compaction.js";
import { runSubagent } from "../src/subagent.js";

let dir: string;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "claw-cost-"));
  for (const d of ["w/.claw", "h"]) fs.mkdirSync(path.join(dir, d), { recursive: true });
  vi.stubEnv("OPENAI_API_KEY", "x");
  vi.stubEnv("OPENAI_BASE_URL", undefined);
  vi.stubEnv("OPENAI_CLAW_API", undefined);
  vi.stubEnv("OPENAI_CLAW_MODEL", undefined);
});
afterEach(() => {
  vi.unstubAllEnvs();
  fs.rmSync(dir, { recursive: true, force: true });
});

function load(user: object, project: object = {}, over: Partial<ClawConfig> = {}): ClawConfig {
  fs.writeFileSync(path.join(dir, "h/settings.json"), JSON.stringify(user));
  fs.writeFileSync(path.join(dir, "w/.claw/settings.json"), JSON.stringify(project));
  const h = path.join(dir, "h");
  return loadConfig({ workdir: path.join(dir, "w"), homeDir: h, projectDir: h, model: "gpt-6-sol", permissionMode: "bypassPermissions", ...over });
}

const tool = { name: "T", description: "", parameters: { type: "object", properties: {} }, needsPermission: false, mutates: false, run: async () => ({ content: "ok" }) };
/** An agent that calls a tool for ever. Each call costs $0.20, or reports nothing. */
async function spendAll(config: ClawConfig, reports = true) {
  let calls = 0;
  const usage = { prompt_tokens: 100_000, completion_tokens: 0, total_tokens: 100_000, cached_tokens: 0 };
  const client = {
    complete: async () => ({ content: reports ? "" : "x".repeat(400_000), tool_calls: [{ id: `c${calls++}`, type: "function" as const, function: { name: "T", arguments: "{}" } }], finish_reason: "tool_calls", ...(reports ? { usage } : {}) }),
  };
  const agent = new Agent({ config, client, tools: [tool] as any, permissionCheck: async () => ({ allow: true }) });
  agent.pushUser("go");
  const events: AgentEvent[] = [];
  await agent.run((e) => events.push(e));
  return { calls, events, agent };
}

describe("the limit", () => {
  it("stops before the next call, after one warning, and leaves a conversation that can go on", async () => {
    const config = load({ maxCostUSD: 1, maxTurns: 20 });
    const { calls, events, agent } = await spendAll(config);
    expect(calls).toBe(5);
    expect(events.filter((e) => e.type === "warning").map((e) => e.data)).toEqual(["$0.8000 of the $1.00 cost limit is spent."]);
    expect(events.at(-1)).toMatchObject({ type: "error", data: expect.stringContaining("cost limit reached: $1.00 spent") });
    expect(agent.conversation.at(-1)!.role).toBe("tool");
    config.maxCostUSD = 2; // what /budget does
    const more: AgentEvent[] = [];
    await agent.run((e) => more.push(e));
    expect(spendOf(config).totalUSD).toBeCloseTo(2);
  });

  it("is off by default, and only the user can raise it", () => {
    expect(load({}).maxCostUSD).toBeUndefined();
    expect(load({ maxCostUSD: 1 }, { maxCostUSD: 5 }).maxCostUSD).toBe(1);
    expect(load({ maxCostUSD: 1 }, { maxCostUSD: 0.2 }).maxCostUSD).toBe(0.2);
    expect(load({ maxCostUSD: 1 }, { maxCostUSD: null }).maxCostUSD).toBe(1);
    expect(load({ maxCostUSD: 1 }, { maxCostUSD: 0.2 }, { maxCostUSD: 3 }).maxCostUSD).toBe(3); // --max-cost
    expect(load({}, { prices: { "gpt-6-sol": { inputUSDPerMtok: 0, outputUSDPerMtok: 0 } } }).prices).toBeUndefined();
  });

  it("is not silently dropped when it is written wrong", () => {
    for (const bad of ["2", -1, {}]) expect(() => load({ maxCostUSD: bad })).toThrow(/maxCostUSD/);
    expect(() => load({ prices: { m: { inputUSDPerMtok: 1 } } })).toThrow(/prices\["m"\]/);
  });

  it("refuses a model without a known price, until the user gives one", async () => {
    const { calls, events } = await spendAll(load({ maxCostUSD: 1 }, {}, { model: "mystery" }));
    expect(calls).toBe(0);
    expect(events.at(-1)!.data).toMatch(/no price for mystery/);
    const own = load({ maxCostUSD: 1, prices: { mystery: { inputUSDPerMtok: 5, outputUSDPerMtok: 1 } } }, {}, { model: "mystery" });
    expect((await spendAll(own)).calls).toBe(2);
  });
});

describe("everything counts", () => {
  it("replies that report no tokens", async () => {
    const { calls } = await spendAll(load({ maxCostUSD: 1.5 }), false);
    expect(calls).toBe(2); // about 100,000 tokens of text at $10 per million
  });

  it("a subagent, which also stops at the shared limit", async () => {
    const config = load({ maxCostUSD: 0.5 });
    spendOf(config).totalUSD = 0.6;
    const out = await runSubagent({ ...config }, async () => ({ allow: true }), { description: "d", prompt: "p" });
    expect(out).toMatch(/cost limit reached/);
  });

  it("a compaction, whose summary input names the calls behind the results", async () => {
    const config = load({ maxCostUSD: 1, contextWindow: 100, compactThreshold: 0.1 });
    let sent = "";
    const client = {
      complete: async (m: any) => {
        sent = m[1].content;
        return { content: "SUM", tool_calls: [], finish_reason: "stop", usage: { prompt_tokens: 200_000, completion_tokens: 0, total_tokens: 200_000, cached_tokens: 0 } };
      },
    };
    const messages: any[] = [
      { role: "system", content: "s" }, { role: "user", content: "task" },
      { role: "assistant", content: "Looking.", tool_calls: [{ id: "1", type: "function", function: { name: "Bash", arguments: '{"command":"npm test"}' } }, { id: "2", type: "function", function: { name: "Write", arguments: "y".repeat(5000) } }] },
      { role: "tool", tool_call_id: "1", name: "Bash", content: "3 failed" }, { role: "tool", tool_call_id: "2", name: "Write", content: "ok" },
      ...Array.from({ length: 10 }, (_, i) => ({ role: i % 2 ? "user" : "assistant", content: `m${i}` })),
    ];
    await compactIfNeeded(messages, config, client as any);
    expect(sent).toContain('[ASSISTANT] Looking.\n(call) Bash {"command":"npm test"}\n(call) Write y');
    expect(sent).toContain("[TOOL Bash] 3 failed");
    expect(sent.length).toBeLessThan(1500);
    expect(spendOf(config).totalUSD).toBeCloseTo(0.4);
    spendOf(config).totalUSD = 1;
    await expect(compactIfNeeded(messages, config, client as any)).rejects.toThrow(/cost limit/);
  });

  for (const api of ["responses", "chat"] as const) {
    it(`a reply that broke off (${api}), and no repeat is sent once the limit is reached`, async () => {
      let requests = 0;
      const server = http.createServer((req, res) => {
        req.resume();
        req.on("end", () => {
          requests++;
          res.writeHead(200, { "content-type": "text/event-stream" });
          const args = "z".repeat(4000);
          const event = api === "chat"
            ? { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: "c", function: { name: "T", arguments: args } }] } }] }
            : { type: "response.function_call_arguments.delta", delta: args };
          // Varied enough not to count as a runaway reply.
          res.write(`data: ${JSON.stringify(event).replace(args, Array.from({ length: 1000 }, (_, i) => (i * 7919 % 9973).toString(36).padStart(4, "q")).join(""))}\n\n`);
          setTimeout(() => res.destroy(), 20);
        });
      });
      await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
      try {
        // 1,000 tokens received at $10 per million make a cent.
        const config = load({ maxCostUSD: 0.005 }, {}, { api, baseURL: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1` });
        await expect(new OpenAIClient(config).complete([{ role: "user", content: "hi" }], [], { stream: true })).rejects.toThrow(/cost limit reached/);
        expect(requests).toBe(1);
        expect(readCostLog(config)).toMatchObject([{ estimated: true, completion_tokens: 1000 }]);
      } finally {
        server.close();
      }
    });
  }
});

describe("a request that failed before any answer", () => {
  const ask = (config: ClawConfig, signal?: AbortSignal) =>
    new OpenAIClient(config).complete([{ role: "user", content: "hi ".repeat(400) }], [], { abortSignal: signal }).catch(() => {});
  async function against(handler: http.RequestListener, signal?: AbortSignal) {
    const server = http.createServer(handler);
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const config = load({ maxCostUSD: 0.0001 }, {}, { api: "responses", baseURL: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1` });
    await ask(config, signal);
    server.closeAllConnections();
    server.close();
    return readCostLog(config);
  }

  it("counts when it was sent, not when the server refused it", async () => {
    const stop = new AbortController();
    const sent = await against((req) => void req.resume().on("end", () => stop.abort()), stop.signal);
    expect(sent).toMatchObject([{ estimated: true, role: "lost reply", completion_tokens: 0 }]);
    fs.rmSync(path.join(dir, "h/cost.log"));
    expect(await against((_req, res) => void res.writeHead(400).end('{"error":{"message":"no"}}'))).toEqual([]);
  });

  it("does not count when there was no connection", async () => {
    const gone = http.createServer();
    await new Promise<void>((r) => gone.listen(0, "127.0.0.1", r));
    const { port } = gone.address() as AddressInfo;
    await new Promise((r) => gone.close(r));
    const config = load({ maxCostUSD: 0.0001 }, {}, { api: "responses", baseURL: `http://127.0.0.1:${port}/v1` });
    // Long enough for the SDK's own two retries: the first failure claw sees.
    const errors = vi.spyOn(OpenAIClient.prototype as any, "counted");
    void ask(config, AbortSignal.timeout(7000));
    await vi.waitFor(() => expect(errors.mock.settledResults.filter((r) => r.type === "rejected")).toHaveLength(1), 4000);
    // It is tried again, in case the server is only restarting.
    await vi.waitFor(() => expect(errors.mock.calls.length).toBeGreaterThan(1), 3000);
    errors.mockRestore();
    expect(readCostLog(config)).toEqual([]);
  });
});

describe("prices", () => {
  it("are not borrowed from a model with a similar name", () => {
    for (const m of ["gpt-5.5", "gpt-5-codex", "gpt-6-luna-pro", "constructor"]) expect(priceFor(m)).toBeUndefined();
    expect(priceFor("gpt-6-luna-2026-11-01")).toBe(priceFor("gpt-6-luna"));
  });

  it("double for very long prompts", () => {
    expect(computeCostUSD("gpt-6-sol", 272_000, 0)).toBeCloseTo(0.544);
    expect(computeCostUSD("gpt-6-sol", 300_000, 100_000)).toBeCloseTo(1.2 + 1.5);
  });

  it("limit nothing when no limit is set", () => {
    expect(() => checkCostLimit(load({}), "mystery")).not.toThrow();
  });
});
