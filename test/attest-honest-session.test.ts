import { describe, it, expect, beforeAll, afterAll } from "vitest";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { Agent, type AgentClient } from "../src/agent.js";
import { Attestor, createIdentity, verifyAttestation, type AttestorIdentity } from "../src/attest/index.js";
import { findCommand } from "../src/commands/index.js";
import { SessionAttestor } from "../src/attest/index.js";
import { loadSession, saveSession } from "../src/session.js";
import { prepareUserMessage } from "../src/input.js";
import { readTool } from "../src/tools/read.js";
import type { ClawConfig } from "../src/config.js";
import type { ChatMessage, CompletionResult } from "../src/client.js";

// An untouched session must pass its own audit, whatever happened in it, and
// an edited one must not. These run the real agent loop, signer and verifier.

let home: string;
let id: AttestorIdentity;
const cfg = (extra: Partial<ClawConfig> = {}): ClawConfig =>
  ({
    workdir: home, homeDir: home, projectDir: home, memoryDir: home, model: "test", apiKey: "x",
    allowedTools: [], deniedTools: [], contextWindow: 1_000_000, compactThreshold: 0.8,
    permissionMode: "ask", maxTurns: 50, maxToolResultChars: 50_000, models: {}, ...extra,
  }) as ClawConfig;

beforeAll(async () => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), "claw-honest-"));
  fs.writeFileSync(path.join(home, "note.txt"), "alpha beta");
  fs.writeFileSync(path.join(home, "dot.png"), Buffer.from("89504e470d0a1a0a", "hex"));
  id = await createIdentity(cfg());
});
afterAll(() => fs.rmSync(home, { recursive: true, force: true }));

const say = (content: string | null, finish_reason = "stop"): CompletionResult => ({ content, tool_calls: [], finish_reason });
const use = (name: string, args: string): CompletionResult => ({
  content: null,
  tool_calls: [{ id: `call_${name}`, type: "function", function: { name, arguments: args } }],
  finish_reason: "tool_calls",
});

function session(replies: CompletionResult[], config = cfg()) {
  const client: AgentClient = { complete: async () => replies.shift() ?? say("done") };
  const agent = new Agent({ config, tools: [readTool], systemPrompt: "s", permissionCheck: async () => ({ allow: true }), client });
  const attestor = new Attestor(id);
  return {
    agent,
    attestor,
    async turn(text: string) {
      const { content } = prepareUserMessage(text, config);
      attestor.record("user_prompt", { content });
      agent.pushUser(content);
      await agent.run((e) => void attestor.onAgentEvent(e));
    },
    async audit(edit: (m: ChatMessage[]) => ChatMessage[] = (m) => m) {
      const saved = edit(JSON.parse(JSON.stringify(agent.conversation)));
      return verifyAttestation(await attestor.finalize("s"), { strict: true, sessionMessages: saved as any });
    },
  };
}

describe("an untouched session passes its audit", () => {
  it.each([
    ["optional arguments sent as null", use("Read", '{"file_path":"note.txt","offset":null,"limit":null,"pages":null}')],
    ["a tool that does not exist", use("Nope", '{"a":1}')],
    ["arguments that are not JSON", use("Read", "{oops")],
    ["arguments that fail the schema", use("Read", '{"file_path":""}')],
    ["empty arguments", use("Read", "")],
  ])("after a call with %s", async (_name, reply) => {
    const s = session([reply]);
    await s.turn("go");
    expect((await s.audit()).reasons).toEqual([]);
  });

  it.each([["a text file", "see @note.txt"], ["an image", "see @dot.png"]])("with %s attached", async (_name, prompt) => {
    const s = session([]);
    await s.turn(prompt);
    expect((await s.audit()).reasons).toEqual([]);
  });

  it("after automatic compaction", async () => {
    const s = session([]);
    for (let i = 0; i < 8; i++) await s.turn(`turn ${i}`);
    (s.agent as any).lastPromptTokens = 900_000;
    await s.turn("last");
    expect(JSON.stringify(s.agent.conversation)).toContain("<conversation-summary>");
    expect((await s.audit()).reasons).toEqual([]);
  });

  it("after /compact", async () => {
    const s = session([]);
    for (let i = 0; i < 8; i++) await s.turn(`turn ${i}`);
    await findCommand("compact", cfg())!.run("", { agent: s.agent, attestor: s.attestor } as any);
    expect(JSON.stringify(s.agent.conversation)).toContain("<conversation-summary>");
    await s.turn("last");
    expect((await s.audit()).reasons).toEqual([]);
  });
});

describe("an edited session fails its audit", () => {
  const edits: [string, string, (m: ChatMessage[]) => ChatMessage[]][] = [
    ["an attached file's text", "see @note.txt", (m) => m.map((x) => (x.role === "user" ? { ...x, content: String(x.content).replace("beta", "gamma") } : x))],
    ["an attached image", "see @dot.png", (m) => m.map((x) => (x.role === "user" ? { ...x, content: [(x.content as any)[0]] } : x))],
  ];
  it.each(edits)("when someone changes %s", async (_name, prompt, edit) => {
    const s = session([]);
    await s.turn(prompt);
    expect((await s.audit(edit)).ok).toBe(false);
  });

  it("when a compaction summary is rewritten", async () => {
    const s = session([]);
    for (let i = 0; i < 8; i++) await s.turn(`turn ${i}`);
    (s.agent as any).lastPromptTokens = 900_000;
    await s.turn("last");
    const report = await s.audit((m) => m.map((x) => (String(x.content).startsWith("<conversation-summary>") ? { ...x, content: "<conversation-summary>\nforged\n</conversation-summary>" } : x)));
    expect(report.ok).toBe(false);
  });

  it("when a message is deleted after a compaction that failed", async () => {
    // A failed compaction rewrites nothing, so it must not excuse missing messages.
    const replies: CompletionResult[] = Array.from({ length: 8 }, () => say("ok"));
    replies.push(say(null), say("ok"));
    const s = session(replies);
    for (let i = 0; i < 8; i++) await s.turn(`turn ${i}`);
    (s.agent as any).lastPromptTokens = 900_000;
    await s.turn("last");
    expect(JSON.stringify(s.agent.conversation)).not.toContain("<conversation-summary>");
    expect((await s.audit()).reasons).toEqual([]);
    expect((await s.audit((m) => m.filter((x) => x.content !== "turn 3"))).ok).toBe(false);
  });
});

describe("commands that replace the conversation", () => {
  const sidecar = (sid: string) => path.join(home, "sessions", `${sid}.attest.json`);
  const audit = async (sid: string) =>
    verifyAttestation(JSON.parse(fs.readFileSync(sidecar(sid), "utf8")), {
      strict: true,
      sessionMessages: loadSession(cfg(), sid)!.messages as any,
    });

  /** The save-and-sign step both UIs run after each turn. */
  function ui() {
    const agent = new Agent({ config: cfg(), tools: [], systemPrompt: "s", permissionCheck: async () => ({ allow: true }), client: { complete: async () => say("ok") } });
    const attestor = new SessionAttestor(cfg());
    const sessionRef: { current?: string } = {};
    return {
      attestor,
      async turn(text: string) {
        attestor.recordUserPrompt(text);
        agent.pushUser(text);
        await agent.run((e) => attestor.onAgentEvent(e));
        const { id: sid } = saveSession(cfg(), agent.conversation, sessionRef.current);
        sessionRef.current = sid;
        if (attestor.enabled) await attestor.writeSidecar(sid);
        return sid;
      },
      run: async (name: string, args = "") => findCommand(name, cfg())!.run(args, { agent, config: cfg(), sessionRef, attestor } as any),
    };
  }

  it("/clear leaves the first session intact and signs the next one", async () => {
    const u = ui();
    const first = await u.turn("one");
    await u.run("clear");
    const second = await u.turn("two");
    expect(second).not.toBe(first);
    expect((await audit(first)).reasons).toEqual([]);
    expect((await audit(second)).reasons).toEqual([]);
  });

  it("/resume never overwrites a signed session or signs what it did not see", async () => {
    const old = await ui().turn("old");
    const before = fs.readFileSync(sidecar(old), "utf8");
    const u = ui();
    await u.turn("new");
    await u.run("resume", old);
    const continued = await u.turn("more");
    expect(continued).not.toBe(old);
    expect(fs.existsSync(sidecar(continued))).toBe(false);
    expect(fs.readFileSync(sidecar(old), "utf8")).toBe(before);
    expect((await audit(old)).reasons).toEqual([]);
  });

  it("/fork and /save keep a matching signature", async () => {
    const u = ui();
    const a = await u.turn("one");
    await u.run("fork");
    const b = await u.turn("two");
    await u.run("save");
    expect(b).not.toBe(a);
    expect((await audit(a)).reasons).toEqual([]);
    expect((await audit(b)).reasons).toEqual([]);
  });
});
