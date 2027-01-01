import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import http from "node:http";
import type { AddressInfo } from "node:net";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Agent } from "../src/agent.js";
import { OpenAIClient } from "../src/client.js";
import { loadConfig } from "../src/config.js";
import { editTool } from "../src/tools/edit.js";
import { writeTool } from "../src/tools/write.js";
import { bashTool } from "../src/tools/bash.js";

let dir: string;
beforeEach(() => void (dir = fs.mkdtempSync(path.join(os.tmpdir(), "claw-long-"))));
afterEach(() => {
  vi.unstubAllEnvs();
  fs.rmSync(dir, { recursive: true, force: true });
});

const cfg = (extra: object = {}) =>
  ({
    workdir: dir, homeDir: dir, projectDir: dir, memoryDir: path.join(dir, "m"), model: "test", apiKey: "x", models: {},
    allowedTools: [], deniedTools: [], contextWindow: 1e6, compactThreshold: 1, permissionMode: "bypassPermissions",
    maxTurns: 5, maxToolResultChars: 50_000, ...extra,
  }) as any;

/** Runs one response holding these tool calls, and returns the tool messages. */
async function respond(calls: [string, object][]) {
  const tool_calls = calls.map(([name, args], i) => ({ id: `c${i}`, type: "function" as const, function: { name, arguments: JSON.stringify(args) } }));
  const queue = [{ content: null, tool_calls, finish_reason: "tool_calls" }, { content: "ok", tool_calls: [], finish_reason: "stop" }];
  const agent = new Agent({
    config: cfg(),
    tools: [editTool, writeTool, bashTool] as any,
    permissionCheck: async () => ({ allow: true }),
    client: { complete: async () => queue.shift()! } as any,
  });
  agent.pushUser("go");
  await agent.run(() => {});
  return agent.conversation.filter((m: any) => m.role === "tool").map((m: any) => String(m.content));
}

describe("several edits in one response", () => {
  it("are applied in order, and a command between them sees only the earlier ones", async () => {
    const f = path.join(dir, "a.txt");
    fs.writeFileSync(f, "one\n");
    const edit = (old_string: string, new_string: string) => ["Edit", { file_path: f, old_string, new_string }] as [string, object];
    const out = await respond([["Bash", { command: "sleep 0.3; cat a.txt" }], edit("one", "two"), edit("two", "three"), ["Bash", { command: "cat a.txt" }], edit("three", "four")]);
    expect(out[0]).toContain("one");
    expect(out[3]).toContain("three");
    expect(fs.readFileSync(f, "utf8")).toBe("four\n");
  });

  it("do not run a command after an edit that failed, but still apply other edits", async () => {
    fs.writeFileSync(path.join(dir, "a.txt"), "one\n");
    const edit = (old_string: string, new_string: string) => ["Edit", { file_path: path.join(dir, "a.txt"), old_string, new_string }] as [string, object];
    const out = await respond([edit("absent", "x"), ["Bash", { command: "touch ran" }], edit("one", "two")]);
    expect(out[1]).toMatch(/^Not run/);
    expect(fs.existsSync(path.join(dir, "ran"))).toBe(false);
    expect(fs.readFileSync(path.join(dir, "a.txt"), "utf8")).toBe("two\n");
  });

  it("lets other calls still run side by side", async () => {
    const wait = (me: string, other: string) => ["Bash", { command: `touch ${me}; for i in $(seq 40); do [ -e ${other} ] && echo met && exit; sleep 0.05; done; echo alone` }] as [string, object];
    const out = await respond([wait("a", "b"), wait("b", "a")]);
    expect(out.every((o) => o.includes("met"))).toBe(true);
  });
});

it("Edit can delete text and Write can make an empty file", async () => {
  const f = path.join(dir, "a.txt");
  fs.writeFileSync(f, "keep drop");
  await respond([["Edit", { file_path: f, old_string: " drop", new_string: "" }], ["Write", { file_path: path.join(dir, "__init__.py"), content: "" }]]);
  expect(fs.readFileSync(f, "utf8")).toBe("keep");
  expect(fs.readFileSync(path.join(dir, "__init__.py"), "utf8")).toBe("");
  const [none] = await respond([["Edit", { file_path: f, old_string: "", new_string: "x" }]]);
  expect(none).toMatch(/must not be empty/);
});

it("the turn limit leaves room for a long task", () => {
  vi.stubEnv("OPENAI_API_KEY", "x");
  expect(loadConfig({ workdir: dir, homeDir: dir, projectDir: dir }).maxTurns).toBe(200);
});

describe("a lost connection", () => {
  const user = [{ role: "user" as const, content: "hi" }];
  const serve = async (handler: http.RequestListener) => {
    const server = http.createServer(handler);
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`, close: () => server.close() };
  };

  it("is retried past the SDK's own attempts", async () => {
    let n = 0;
    const s = await serve((req, res) => {
      if (++n <= 4) return void req.socket.destroy();
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ choices: [{ message: { content: "back" }, finish_reason: "stop" }] }));
    });
    try {
      const r = await new OpenAIClient(cfg({ baseURL: s.url, api: "chat" })).complete(user, [], {});
      expect(r.content).toBe("back");
    } finally { s.close(); }
  }, 30_000);

  it("is not retried when waiting cannot help", async () => {
    let n = 0;
    vi.stubGlobal("fetch", async () => {
      n++;
      throw Object.assign(new TypeError("fetch failed"), { cause: Object.assign(new Error("certificate has expired"), { code: "CERT_HAS_EXPIRED" }) });
    });
    try {
      await expect(new OpenAIClient(cfg({ baseURL: "https://127.0.0.1:1/v1", api: "chat" })).complete(user, [], {})).rejects.toThrow(/CERT_HAS_EXPIRED/);
      expect(n).toBe(3); // the SDK's own attempts
    } finally { vi.unstubAllGlobals(); }
  }, 30_000);

  it("stops waiting when the user interrupts", async () => {
    const s = await serve((req) => void req.socket.destroy());
    const stop = new AbortController();
    setTimeout(() => stop.abort(), 3_500);
    const t = Date.now();
    try {
      await expect(new OpenAIClient(cfg({ baseURL: s.url, api: "chat" })).complete(user, [], { abortSignal: stop.signal })).rejects.toThrow(/abort/i);
      expect(Date.now() - t).toBeLessThan(4_500);
    } finally { s.close(); }
  }, 30_000);
});
