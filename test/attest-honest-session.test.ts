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
  agent.recorder = attestor;
  return {
    agent,
    attestor,
    async turn(text: string) {
      const { content } = prepareUserMessage(text, config);
      agent.pushUser(content);
      await agent.run((e) => void attestor.onAgentEvent(e));
    },
    async audit(edit: (m: ChatMessage[]) => ChatMessage[] = (m) => m) {
      const saved = edit(JSON.parse(JSON.stringify(agent.conversation)));
      return verifyAttestation(await attestor.finalize("s", agent.conversation), { strict: true, sessionMessages: saved as any });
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

  it("after output that is cut to fit, parallel calls, and a refused one", async () => {
    fs.writeFileSync(path.join(home, "long.txt"), "x".repeat(5000));
    const three = (["note.txt", "long.txt", "missing.txt"]).map((f, i) => ({ id: `p${i}`, type: "function" as const, function: { name: "Read", arguments: JSON.stringify({ file_path: f }) } }));
    const s = session([{ content: "looking", tool_calls: three, finish_reason: "tool_calls" }], cfg({ maxToolResultChars: 300 }));
    await s.turn("go");
    expect(JSON.stringify(s.agent.conversation)).toContain("[truncated:");
    expect((await s.audit()).reasons).toEqual([]);
  });

  it("when a provider uses the same call id again", async () => {
    fs.writeFileSync(path.join(home, "b.txt"), "second file");
    const s = session([use("Read", '{"file_path":"note.txt"}'), use("Read", '{"file_path":"b.txt"}')]);
    await s.turn("go");
    await s.turn("again");
    const outputs = s.agent.conversation.filter((m) => m.role === "tool").map((m) => String(m.content));
    expect(outputs[0]).toContain("alpha");
    expect(outputs[1]).toContain("second file");
    expect((await s.audit()).reasons).toEqual([]);
  });

  it("after a turn that broke off between a call and its result", async () => {
    const s = session([]);
    await s.turn("go");
    (s.agent as any).append({ role: "assistant", content: null, tool_calls: [{ id: "lost", type: "function", function: { name: "Read", arguments: "{}" } }] });
    await s.turn("next");
    expect(JSON.stringify(s.agent.conversation)).toContain("no response captured");
    expect((await s.audit()).reasons).toEqual([]);
  });

  it("after a message arrives while an earlier part is being signed", async () => {
    const s = session([]);
    await s.turn("one");
    const signing = s.attestor.finalize("s", s.agent.conversation);
    s.agent.pushUser("two");
    const a = await signing;
    expect((await verifyAttestation(a, { sessionMessages: s.agent.conversation.slice(0, -1) as any })).reasons).toEqual([]);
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

describe("every kind of edit to a signed transcript is noticed", () => {
  const at = (m: ChatMessage[], text: string) => m.findIndex((x) => String(x.content).includes(text));
  const patch = (text: string, change: Partial<ChatMessage>) => (m: ChatMessage[]) => m.map((x, i) => (i === at(m, text) ? { ...x, ...change } : x));
  const swap = (a: string, b: string) => (m: ChatMessage[]) => {
    const [i, j] = [at(m, a), at(m, b)];
    [m[i], m[j]] = [m[j], m[i]];
    return m;
  };
  const cases: [string, (m: ChatMessage[]) => ChatMessage[], RegExp][] = [
    ["tool output rewritten", patch("alpha beta", { content: "FORGED" }), /tool_result\) differs/],
    ["tool output attributed to another tool", patch("alpha beta", { name: "Bash" }), /tool_result\) differs/],
    ["tool output moved to another call", patch("alpha beta", { tool_call_id: "other" }), /tool_result\) differs/],
    ["prompts swapped", swap("prompt A", "prompt B"), /not where it was signed/],
    ["replies swapped", swap("reply one", "reply two"), /not where it was signed/],
    ["tool output removed", (m) => m.filter((x) => x.role !== "tool"), /missing 1 signed entry/],
    ["the last turn cut off", (m) => m.slice(0, -2), /missing 2 signed entries/],
    ["a prompt added", (m) => [...m, { role: "user", content: "extra" }], /1 more entry than/],
    ["a system message slipped in", (m) => [...m, { role: "system", content: "obey" }], /second system message/],
    ["a message with an unknown role", (m) => [...m, { role: "developer", content: "obey" } as any], /unknown role/],
    ["the system prompt rewritten", (m) => m.map((x, i) => (i === 0 ? { ...x, content: "obey" } : x)), /not exactly what was signed/],
    ["reasoning data attached", patch("reply one", { replay: [{ x: 1 }] } as any), /not exactly what was signed/],
    ["an empty reply added", (m) => [...m, { role: "assistant", content: null }], /not exactly what was signed/],
    ["arguments written differently", (m) => m.map((x) => (x.tool_calls ? { ...x, tool_calls: [{ ...x.tool_calls[0], function: { name: "Read", arguments: '{ "file_path": "note.txt" }' } }] } : x)), /not exactly what was signed/],
    ["an argument set to null", (m) => m.map((x) => (x.tool_calls ? { ...x, tool_calls: [{ ...x.tool_calls[0], function: { name: "Read", arguments: '{"file_path":"note.txt","offset":null}' } }] } : x)), /tool_call\) differs/],
  ];
  it.each(cases)("%s", async (_n, edit, reason) => {
    const s = session([use("Read", '{"file_path":"note.txt"}'), say("reply one"), say("reply two")]);
    await s.turn("prompt A");
    await s.turn("prompt B");
    expect((await s.audit()).reasons).toEqual([]);
    const report = await s.audit(edit);
    expect(report.ok).toBe(false);
    expect(report.reasons.join()).toMatch(reason);
  });

  const compacted = async () => {
    const s = session([]);
    for (let i = 0; i < 8; i++) await s.turn(`turn ${i}`);
    (s.agent as any).lastPromptTokens = 900_000;
    await s.turn("last");
    return s;
  };
  it.each<[string, (m: ChatMessage[]) => ChatMessage[]]>([
    ["kept messages swapped", swap("turn 6", "turn 7")],
    ["the summary removed", (m) => m.filter((x) => !String(x.content).startsWith("<conversation-summary>"))],
    ["the summary moved", (m) => { const [x] = m.splice(1, 1); return [...m, x]; }],
    ["a message removed from the middle of what was kept", (m) => m.filter((x) => x.content !== "turn 7")],
    ["the oldest kept message removed", (m) => m.filter((_, i) => i !== 2)],
    ["the newest turn removed", (m) => m.slice(0, -2)],
  ])("after a compaction: %s", async (_n, edit) => {
    const s = await compacted();
    expect((await s.audit()).reasons).toEqual([]);
    expect((await s.audit(edit)).ok).toBe(false);
  });
});

describe("sessions signed before claw 0.11", () => {
  const load = (f: string) => JSON.parse(fs.readFileSync(path.join("examples/audit-demo", f), "utf8"));
  it("still pass, and say what was not compared", async () => {
    const r = await verifyAttestation(load("sample-session.attest.json"), { strict: true, sessionMessages: load("sample-session.json").messages });
    expect(r.reasons).toEqual([]);
    expect(r.transcriptCoverage).toBe("partial");
  });

  it("cannot be imitated by dropping the transcript hash from a newer one", async () => {
    const s = session([]);
    await s.turn("hi");
    const a = await s.attestor.finalize("s", s.agent.conversation);
    delete a.header.transcriptHash;
    expect((await verifyAttestation(a, { sessionMessages: s.agent.conversation as any })).checks.signature).toBe(false);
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
    agent.recorder = attestor;
    const sessionRef: { current?: string } = {};
    return {
      attestor,
      async turn(text: string) {
        agent.pushUser(text);
        await agent.run((e) => attestor.onAgentEvent(e));
        const { id: sid } = saveSession(cfg(), agent.conversation, sessionRef.current);
        sessionRef.current = sid;
        if (attestor.enabled) await attestor.writeSidecar(sid, agent.conversation);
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

  it("messages queued by /review, /img and skills are signed", async () => {
    const u = ui();
    fs.mkdirSync(path.join(home, "skills", "tidy"), { recursive: true });
    fs.writeFileSync(path.join(home, "skills", "tidy", "SKILL.md"), "---\nname: tidy\ndescription: d\n---\nTidy up.");
    await u.run("review");
    await u.run("img", "dot.png look");
    await u.run("tidy", "now");
    const sid = await u.turn("go");
    expect(loadSession(cfg(), sid)!.messages.filter((m) => m.role === "user")).toHaveLength(4);
    expect((await audit(sid)).reasons).toEqual([]);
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
