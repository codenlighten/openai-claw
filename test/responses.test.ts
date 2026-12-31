import { describe, it, expect, afterEach } from "vitest";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { OpenAIClient, usesResponsesApi, type ChatMessage } from "../src/client.js";
import { toResponsesInput } from "../src/responses.js";
import { compactIfNeeded } from "../src/memory/compaction.js";
import { lsTool } from "../src/tools/ls.js";
import type { ClawConfig } from "../src/config.js";

const MODEL = "gpt-6-luna";
const reasoning = { type: "reasoning", id: "rs_1", summary: [], encrypted_content: "OPAQUE" };
const preamble = {
  type: "message", id: "msg_1", role: "assistant", status: "completed", phase: "commentary",
  content: [{ type: "output_text", text: "Looking.", annotations: [] }],
};
const call = { type: "function_call", id: "fc_1", call_id: "call_1", name: "LS", arguments: '{"path":"."}', status: "completed" };
const usage = { input_tokens: 100, input_tokens_details: { cached_tokens: 40 }, output_tokens: 20, total_tokens: 120 };

let server: http.Server | undefined;
afterEach(() => {
  server?.closeAllConnections();
  server?.close();
});

/** Serve one scripted response and capture the request. `cut` drops the connection before the end. */
async function client(response: any, opts: { cut?: boolean; config?: Partial<ClawConfig> } = {}) {
  const seen: { url?: string; body?: any; requests: number } = { requests: 0 };
  const script = Array.isArray(response) ? response : [response];
  server = http.createServer((q, r) => {
    let raw = "";
    q.on("data", (c) => (raw += c));
    q.on("end", () => {
      const response = script[Math.min(seen.requests++, script.length - 1)];
      seen.url = q.url;
      seen.body = JSON.parse(raw);
      if (!seen.body.stream) {
        r.setHeader("content-type", "application/json");
        return void r.end(JSON.stringify(response));
      }
      r.writeHead(200, { "content-type": "text/event-stream" });
      const send = (e: any) => r.write(`event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`);
      response.output.forEach((item: any, output_index: number) => {
        send({ type: "response.output_item.added", output_index, item });
        if (item.type === "message") for (const c of item.content) send({ type: "response.output_text.delta", output_index, delta: c.text });
      });
      if (!opts.cut) send({ type: `response.${response.status}`, response });
      r.end();
    });
  });
  await new Promise<void>((done) => server!.listen(0, "127.0.0.1", () => done()));
  const baseURL = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;
  return { seen, client: new OpenAIClient({ model: MODEL, apiKey: "x", baseURL, api: "responses", ...opts.config } as ClawConfig) };
}
const user: ChatMessage = { role: "user", content: "list files" };

describe("choosing the API", () => {
  it("uses Responses for OpenAI and Chat Completions for anything else, unless told", () => {
    expect(usesResponsesApi({})).toBe(true);
    expect(usesResponsesApi({ baseURL: "https://api.openai.com/v1" })).toBe(true);
    expect(usesResponsesApi({ baseURL: "http://localhost:8000/v1" })).toBe(false);
    expect(usesResponsesApi({ baseURL: "https://api.openai.com.evil.example/v1" })).toBe(false);
    expect(usesResponsesApi({ api: "chat" })).toBe(false);
    expect(usesResponsesApi({ api: "responses", baseURL: "http://localhost:8000/v1" })).toBe(true);
  });
});

describe("Responses API requests", () => {
  it("does not store transcripts, and sends flat strict tools", async () => {
    const { client: c, seen } = await client({ status: "completed", output: [preamble], usage });
    await c.complete([{ role: "system", content: "sys" }, user], [lsTool], {});
    expect(seen.url).toBe("/v1/responses");
    expect(seen.body.store).toBe(false);
    expect(seen.body.tools[0]).toMatchObject({ type: "function", name: "LS", strict: true });
    expect(seen.body.input).toEqual([{ role: "system", content: "sys" }, { role: "user", content: "list files" }]);
    expect(seen.body).not.toHaveProperty("reasoning");
  });

  it("sends reasoning options only to reasoning models", async () => {
    const config = { reasoningEffort: "low" };
    const a = await client({ status: "completed", output: [preamble] }, { config });
    await a.client.complete([user], [], {});
    expect(a.seen.body.reasoning).toEqual({ effort: "low" });
    server!.close();
    const b = await client({ status: "completed", output: [preamble] }, { config: { ...config, model: "gpt-4.1-mini" } });
    await b.client.complete([user], [], {});
    expect(b.seen.body).not.toHaveProperty("reasoning");
    expect(b.seen.body).not.toHaveProperty("include");
  });

  it("converts images", () => {
    expect(
      toResponsesInput([{ role: "user", content: [{ type: "text", text: "see" }, { type: "image_url", image_url: { url: "data:x" } }] }], MODEL)
    ).toEqual([{ role: "user", content: [{ type: "input_text", text: "see" }, { type: "input_image", image_url: "data:x", detail: "auto" }] }]);
  });
});

describe("a tool turn", () => {
  it("streams text, returns the call and usage, and replays every item verbatim", async () => {
    const { client: c } = await client({ status: "completed", output: [reasoning, preamble, call], usage });
    let streamed = "";
    const r = await c.complete([user], [lsTool], { stream: true, onDelta: (t) => (streamed += t) });
    expect(streamed).toBe("Looking.");
    expect(r.content).toBe("Looking.");
    expect(r.finish_reason).toBe("tool_calls");
    expect(r.tool_calls).toEqual([{ id: "call_1", type: "function", function: { name: "LS", arguments: '{"path":"."}' } }]);
    expect(r.usage).toEqual({ prompt_tokens: 100, completion_tokens: 20, total_tokens: 120, cached_tokens: 40 });

    const turn: ChatMessage = { role: "assistant", content: r.content, tool_calls: r.tool_calls, replay: r.replay };
    const saved = JSON.parse(JSON.stringify([user, turn, { role: "tool", tool_call_id: "call_1", content: "a.txt" }]));
    expect(toResponsesInput(saved, MODEL)).toEqual([
      { role: "user", content: "list files" },
      reasoning,
      preamble,
      call,
      { type: "function_call_output", call_id: "call_1", output: "a.txt" },
    ]);
  });

  it("rebuilds the turn without reasoning for another model or an edited history", () => {
    const turn: ChatMessage = {
      role: "assistant",
      content: "Looking.",
      tool_calls: [{ id: "call_1", type: "function", function: { name: "LS", arguments: call.arguments } }],
      replay: { model: MODEL, items: [reasoning, preamble, call] },
    };
    const visibleCall = { type: "function_call", call_id: "call_1", name: "LS", arguments: call.arguments };
    // Another model: same items and phase, no reasoning, no ids.
    expect(toResponsesInput([turn], "gpt-6-sol")).toEqual([{ role: "assistant", content: "Looking.", phase: "commentary" }, visibleCall]);
    expect(toResponsesInput([turn], "gpt-4.1-mini")).toEqual([{ role: "assistant", content: "Looking." }, visibleCall]);
    // Edited text, arguments or calls: the visible message wins.
    expect(toResponsesInput([{ ...turn, content: "Edited." }], MODEL)).toEqual([{ role: "assistant", content: "Edited." }, visibleCall]);
    expect(toResponsesInput([{ ...turn, tool_calls: undefined }], MODEL)).toEqual([{ role: "assistant", content: "Looking." }]);
    const edited = [{ ...turn.tool_calls![0], function: { name: "LS", arguments: '{"path":"/"}' } }];
    expect(toResponsesInput([{ ...turn, tool_calls: edited }], MODEL)[1]).toEqual({ ...visibleCall, arguments: '{"path":"/"}' });
  });

  it("never sends replay items to Chat Completions", async () => {
    const { client: c, seen } = await client(
      { choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }] },
      { config: { api: "chat" } }
    );
    await c.complete([user, { role: "assistant", content: "x", replay: { model: MODEL, items: [reasoning] } }], [], {});
    expect(seen.body.messages[1]).toEqual({ role: "assistant", content: "x" });
  });
});

describe("turns that do not finish", () => {
  it("reports a cut-off turn as length, drops the partial call, and does not replay it", async () => {
    const partial = { ...call, arguments: '{"pa', status: "incomplete" };
    const { client: c } = await client({
      status: "incomplete", incomplete_details: { reason: "max_output_tokens" }, output: [reasoning, partial], usage,
    });
    const r = await c.complete([user], [lsTool], { stream: true });
    expect(r).toMatchObject({ finish_reason: "length", tool_calls: [], content: null });
    expect(r.replay).toBeUndefined();
  });

  it("keeps a finished call with bad arguments, so the agent can report it", async () => {
    const { client: c } = await client({ status: "completed", output: [{ ...call, arguments: "{oops" }] });
    const r = await c.complete([user], [lsTool], { stream: true });
    expect(r.finish_reason).toBe("tool_calls");
    expect(r.tool_calls[0].function.arguments).toBe("{oops");
  });

  it("retries a failure reported inside a response when nothing was shown yet", async () => {
    const failed = { status: "failed", error: { code: "server_error", message: "boom" }, output: [] };
    const { client: c, seen } = await client([failed, { status: "completed", output: [preamble] }]);
    expect((await c.complete([user], [], { stream: true })).content).toBe("Looking.");
    expect(seen.requests).toBe(2);
  });

  it("streams exactly the text it saves, across several messages", async () => {
    const empty = { ...preamble, content: [{ type: "output_text", text: "", annotations: [] }] };
    const { client: c } = await client({ status: "completed", output: [empty, preamble, reasoning, { ...preamble, id: "msg_2" }] });
    let streamed = "";
    const r = await c.complete([user], [], { stream: true, onDelta: (t) => (streamed += t) });
    expect(streamed).toBe("Looking.\n\nLooking.");
    expect(r.content).toBe(streamed);
  });

  it("fails instead of passing off half a reply when the connection drops", async () => {
    const { client: c, seen } = await client({ status: "completed", output: [preamble] }, { cut: true });
    await expect(c.complete([user], [], { stream: true })).rejects.toThrow(/Network error/);
    expect(seen.requests).toBe(1); // text was already on screen
  });

  it("surfaces a failed response", async () => {
    const { client: c } = await client({ status: "failed", error: { code: "invalid_prompt", message: "boom" }, output: [] });
    await expect(c.complete([user], [], { stream: true })).rejects.toThrow(/boom/);
  });
});

describe("compaction without a summary", () => {
  it.each([
    [null, "stop"],
    ["half a summ", "length"],
    ["half a summ", "content_filter"],
    ["  ", "stop"],
  ])("leaves the history alone (%s, %s)", async (content, finish_reason) => {
    const messages: ChatMessage[] = Array.from({ length: 20 }, (_, i) => ({ role: i % 2 ? "user" : "assistant", content: `m${i}` }));
    const before = structuredClone(messages);
    const mock = { complete: async () => ({ content, tool_calls: [], finish_reason }) } as any;
    await expect(
      compactIfNeeded(messages, { contextWindow: 10, compactThreshold: 0.5, maxToolResultChars: 1000 } as ClawConfig, mock, true)
    ).rejects.toThrow(/left as it is/);
    expect(messages).toEqual(before);
  });
});
