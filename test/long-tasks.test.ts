import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import OpenAI from "openai";
import { Agent } from "../src/agent.js";
import { makeStrictSchema, OpenAIClient, withSilenceLimit } from "../src/client.js";
import { loadConfig } from "../src/config.js";
import { RunawayGuard } from "../src/runaway.js";
import { readResponseStream } from "../src/responses.js";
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
    maxTurns: 5, maxToolResultChars: 50_000, checkChangedTests: false, ...extra,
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

it("Edit ends with its replacement text, also in strict mode", () => {
  const strict = makeStrictSchema(editTool.parameters);
  expect(Object.keys(strict.properties).at(-1)).toBe("new_string");
  expect(strict.required.at(-1)).toBe("new_string");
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

describe("a reply that stops arriving", () => {
  afterEach(() => void vi.useRealTimers());
  const user = [{ role: "user" as const, content: "hi" }];
  /** Sends these events, then nothing: no end and no error. */
  const stalled = (events: object[], state: { aborted?: boolean }) => ({
    controller: { abort: () => void (state.aborted = true) },
    async *[Symbol.asyncIterator]() {
      yield* events;
      await new Promise(() => {});
    },
  });
  const whole = (events: object[]) => ({ async *[Symbol.asyncIterator]() { yield* events; } });
  const answer = { id: "r", status: "completed", output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "back" }] }] };
  const replies = {
    responses: { start: { type: "response.created" }, text: { type: "response.output_text.delta", output_index: 0, delta: "half" }, end: { type: "response.completed", response: answer } },
    chat: { start: { choices: [{ delta: {} }] }, text: { choices: [{ delta: { content: "half" } }] }, end: { choices: [{ delta: { content: "back" }, finish_reason: "stop" }] } },
  };

  for (const api of ["responses", "chat"] as const) {
    const make = (queue: object[]) => {
      const client = new OpenAIClient(cfg({ api, model: "gpt-6-luna" }));
      const create = vi.fn(async () => queue.shift()!);
      (client as any).client = { responses: { create }, chat: { completions: { create } } };
      return { client, create };
    };

    it(`is asked for again (${api})`, async () => {
      vi.useFakeTimers();
      const state: { aborted?: boolean } = {};
      const { client, create } = make([stalled([replies[api].start], state), whole([replies[api].end])]);
      const done = client.complete(user, [], { stream: true });
      await vi.advanceTimersByTimeAsync(80_000);
      expect(create).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(20_000);
      expect((await done).content).toBe("back");
      expect(state.aborted).toBe(true);
    });

    it(`ends with an error when half of it was already shown (${api})`, async () => {
      vi.useFakeTimers();
      const { client, create } = make([stalled([replies[api].text], {})]);
      const done = client.complete(user, [], { stream: true }).catch((e) => e.message);
      await vi.advanceTimersByTimeAsync(100_000);
      expect(await done).toMatch(/ETIMEDOUT/);
      expect(create).toHaveBeenCalledTimes(1);
    });
  }

  it("has its connection closed before the next attempt", async () => {
    let closed = false;
    const server = http.createServer((req, res) => {
      req.resume();
      res.on("close", () => (closed = true));
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write('data: {"type":"response.created"}\n\n');
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    try {
      const sdk = new OpenAI({ apiKey: "x", baseURL: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1` });
      const stream = await sdk.responses.create({ model: "m", input: "hi", stream: true });
      const seen: string[] = [];
      await expect((async () => { for await (const e of withSilenceLimit(stream, 200)) seen.push(e.type); })()).rejects.toThrow(/stopped arriving/);
      expect(seen).toEqual(["response.created"]);
      await expect.poll(() => closed, { timeout: 1_000 }).toBe(true);
    } finally { server.close(); }
  });

  it("is not cut off while events still come, however long it takes", async () => {
    vi.useFakeTimers();
    async function* slow() {
      for (let i = 0; i < 5; i++) {
        await new Promise((r) => setTimeout(r, 60_000));
        yield i;
      }
    }
    const got: number[] = [];
    const done = (async () => { for await (const x of withSilenceLimit(slow(), 90_000)) got.push(x); })();
    await vi.advanceTimersByTimeAsync(300_000);
    await done;
    expect(got).toEqual([0, 1, 2, 3, 4]);
  });
});

describe("changing a test that was there before", () => {
  const git = (...a: string[]) => spawnSync("git", ["-c", "user.name=a", "-c", "user.email=a@b.c", ...a], { cwd: dir });
  const file = () => path.join(dir, "test", "a.test.ts");
  const edit = async (old_string: string, new_string: string, f = file()) => (await respond([["Edit", { file_path: f, old_string, new_string }]]))[0];
  beforeEach(() => {
    fs.mkdirSync(path.join(dir, "test"));
    fs.writeFileSync(file(), 'import { a } from "a";\nit("works", () => {\n  expect(a(0)).toBe("empty");\n});\n');
    fs.writeFileSync(path.join(dir, "code.ts"), "expect me\n");
    git("init", "-q");
    git("add", ".");
    git("commit", "-qm", "x");
  });

  it("is pointed out to the model", async () => {
    expect(await edit("a(0)", "a(1)")).toMatch(/existing test, such as: expect\(a\(0\)\)/);
    const [w] = await respond([["Write", { file_path: file(), content: "// gone\n" }]]);
    expect(w).toMatch(/existing test/);
  });

  it("is not claimed for additions, imports, other files, or tests from this session", async () => {
    expect(await edit("});\n", '});\nit("new", () => expect(a(2)).toBe(3));\n')).not.toMatch(/existing test/);
    expect(await edit("a(2)", "a(4)")).not.toMatch(/existing test/);
    expect(await edit("{ a }", "{ a, b }")).not.toMatch(/existing test/);
    expect(await edit("expect me", "x", path.join(dir, "code.ts"))).not.toMatch(/existing test/);
  });
});

describe("a model stuck repeating itself", () => {
  const feed = (text: string) => {
    const guard = new RunawayGuard();
    for (let i = 0; i < text.length; i += 7) guard.add(text.slice(i, i + 7));
  };

  it("is noticed, for spaces as well as longer patterns", () => {
    const fn = fs.readFileSync(new URL("../src/session.ts", import.meta.url), "utf8").slice(0, 900);
    for (const piece of [" ", "* */\\n/", "// TODO: the same long line once more, and then again\\n", fn]) {
      expect(() => feed("const a = 1;" + piece.repeat(80_000 / piece.length)), piece).toThrow(/stuck/);
    }
    let seed = 1;
    const ragged = Array.from({ length: 6_000 }, () => ((seed = (seed * 48271) % 2147483647) % 40 ? "    \n" : "     \n")).join("");
    expect(() => feed(ragged), "uneven whitespace").toThrow(/stuck/);
  });

  it("is not claimed for long but ordinary text", () => {
    const code = fs.readFileSync(new URL("../src/index.ts", import.meta.url), "utf8");
    const table = Array.from({ length: 2_000 }, (_, i) => `| ${i} | 0 | 0 |`).join("\n");
    const indented = Array.from({ length: 2_000 }, (_, i) => " ".repeat(20) + `{ id: ${i}, active: true },`).join("\n");
    for (const text of [code, JSON.stringify(code), table, indented, "=".repeat(4_000)]) expect(() => feed(text)).not.toThrow();
  });

  for (const api of ["responses", "chat"] as const) {
    it(`is stopped and asked again (${api})`, async () => {
      let sent = 0;
      const pieces = api === "responses"
        ? { start: { type: "response.output_item.added", item: { type: "function_call" } }, junk: { type: "response.function_call_arguments.delta", output_index: 0, delta: " ".repeat(50) }, end: { type: "response.completed", response: { id: "r", status: "completed", output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "back" }] }] } } }
        : { start: { choices: [] }, junk: { choices: [{ delta: { tool_calls: [{ index: 0, id: "a", function: { name: "Edit", arguments: " ".repeat(50) } }] } }] }, end: { choices: [{ delta: { content: "back" }, finish_reason: "stop" }] } };
      const endless = { async *[Symbol.asyncIterator]() { yield pieces.start; while (sent < 100_000) { sent++; yield pieces.junk; } } };
      const queue: object[] = [endless, { async *[Symbol.asyncIterator]() { yield pieces.end; } }];
      const client = new OpenAIClient(cfg({ api, model: "gpt-6-luna" }));
      const create = async () => queue.shift()!;
      (client as any).client = { responses: { create }, chat: { completions: { create } } };
      const r = await client.complete([{ role: "user", content: "hi" }], [], { stream: true });
      expect(r.content).toBe("back");
      expect(r.tool_calls).toEqual([]);
      expect(sent).toBeLessThan(400);
    });
  }

  it("is noticed when the server only says that it is alive", async () => {
    vi.useFakeTimers();
    try {
      const wait = async function* (type: string) {
        yield { type: "response.output_item.added", item: { type } } as any;
        for (let i = 0; i < 20; i++) {
          await new Promise((r) => setTimeout(r, 5_000));
          yield { type: "keepalive" } as any;
        }
        yield { type: "response.completed", response: { id: "r" } } as any;
      };
      const read = (type: string) => readResponseStream(wait(type)).then(() => "finished", (e) => e.message);
      const both = [read("function_call"), read("reasoning")];
      await vi.advanceTimersByTimeAsync(101_000);
      expect(await Promise.all(both)).toEqual([expect.stringMatching(/stuck/), "finished"]);
    } finally { vi.useRealTimers(); }
  });
});
