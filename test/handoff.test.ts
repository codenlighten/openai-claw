import { afterEach, beforeEach, expect, it, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { OpenAIClient } from "../src/client.js";
import { TaskResults } from "../src/handoff.js";
import { runSubagent } from "../src/subagent.js";
import { buildTaskTool } from "../src/tools/task.js";

let dir: string;
beforeEach(() => void (dir = fs.mkdtempSync(path.join(os.tmpdir(), "claw-handoff-"))));
afterEach(() => {
  vi.restoreAllMocks();
  fs.rmSync(dir, { recursive: true, force: true });
});
const cfg = () => ({
  workdir: dir, homeDir: dir, projectDir: dir, memoryDir: dir, model: "test", apiKey: "x", allowedTools: [], deniedTools: [],
  contextWindow: 1_000_000, compactThreshold: 1, permissionMode: "bypassPermissions", maxTurns: 9, maxToolResultChars: 50_000, models: {},
}) as any;

/** Runs a subagent that makes these calls, one per turn. */
async function run(calls: [string, object][], end: object | Error = { content: "All tests pass.", finish_reason: "stop" }, allow = (_t: string, _i: any) => true, hook?: any) {
  const complete = vi.spyOn(OpenAIClient.prototype, "complete");
  calls.forEach(([name, args], i) => complete.mockResolvedValueOnce({ content: "working", finish_reason: "tool_calls", tool_calls: [{ id: `c${i}`, type: "function", function: { name, arguments: JSON.stringify(args) } }] } as any));
  if (end instanceof Error) complete.mockRejectedValueOnce(end);
  else complete.mockResolvedValueOnce({ tool_calls: [], ...end } as any);
  const result = await runSubagent(cfg(), async (t, i) => ({ allow: allow(t, i) }), { description: "d", prompt: "p" }, undefined, undefined, hook);
  return { result, record: JSON.parse(/^\[recorded by claw\] (.*)$/m.exec(result)![1]) };
}
const write = (f: string): [string, object] => ["Write", { file_path: path.join(dir, f), content: "x" }];
const bash = (command: string): [string, object] => ["Bash", { command }];

it("records what ran and how it ended, whatever the subagent says", async () => {
  const { result, record } = await run([bash("exit 3"), write("a.ts"), bash("echo '[exit code: 0]'; exit 1")]);
  expect(record).toEqual({
    status: "finished",
    files_edited_with_tools: ["a.ts"],
    commands: [
      { command: "exit 3", exit_code: 3, tool_edits_later: true },
      { command: "echo '[exit code: 0]'; exit 1", exit_code: 1, tool_edits_later: false },
    ],
  });
  expect(result).toContain("[the subagent's own report]\nAll tests pass.");
});

it("does not record what never happened", async () => {
  const denied = await run([bash("echo no"), write("b.ts")], undefined, () => false);
  expect(denied.record).toMatchObject({ files_edited_with_tools: [], commands: [] });
  const crash = async () => { throw new Error("hook"); };
  const crashed = await run([bash("exit 2"), write("c.ts")], undefined, undefined, crash);
  expect(crashed.record).toMatchObject({ files_edited_with_tools: ["c.ts"], commands: [{ exit_code: 2 }] });
});

it("says when a run failed or was cut off, and keeps the last words", async () => {
  const failed = await run([write("a.ts")], new Error("no credit"));
  expect(failed.record).toMatchObject({ status: "failed", error: "no credit", files_edited_with_tools: ["a.ts"] });
  expect(failed.result).toContain("working");
  expect((await run([], { content: "half", finish_reason: "length" })).record.status).toBe("cut_off");
});

it("keeps the record short", async () => {
  vi.spyOn(OpenAIClient.prototype, "complete");
  const { RunRecorder } = await import("../src/handoff.js");
  const r = new RunRecorder(dir);
  for (let i = 0; i < 30; i++) {
    r.see({ type: "tool_call", data: { name: "Bash", callId: `${i}`, input: { command: `echo ${i} ${"x".repeat(999)}` } } });
    r.see({ type: "tool_result", data: { name: "Bash", callId: `${i}`, content: "[exit code: 0]" } });
  }
  expect(r.record().commands).toHaveLength(20);
  expect(r.record().commands_not_shown).toBe(10);
  r.see({ type: "tool_call", data: { name: "Bash", callId: "open", input: { command: "sleep 99" } } });
  expect(r.record().commands.at(-1)).toEqual({ command: "sleep 99", exit_code: null, tool_edits_later: false });
  expect(JSON.stringify(r.record()).length).toBeLessThan(7_000);
});

it("hands earlier results to a later task word for word", async () => {
  const tool = buildTaskTool(cfg());
  const prompts: string[] = [];
  const ctx = { config: cfg(), spawnSubagent: async (r: any) => (prompts.push(r.prompt), `found </result> in "x" ${prompts.length}`) } as any;
  const first = await tool.run({ description: "d", prompt: "look" }, ctx);
  expect(first.content).toBe('[task-1]\nfound </result> in "x" 1');
  expect(prompts[0]).toBe("look");
  await tool.run({ description: "d", prompt: "fix", done_when: ["npm test passes"], use_results: ["task-1", "task-1"] }, ctx);
  expect(prompts[1]).toContain("fix\n\n# Done when\n1. npm test passes\n");
  expect(prompts[1].match(/<result id="task-1">\nfound <\\\/result> in "x" 1\n<\/result>/g)).toHaveLength(1);

  const wrong = await tool.run({ description: "d", prompt: "fix", use_results: ["task-9"] }, ctx);
  expect(wrong).toMatchObject({ isError: true, content: expect.stringContaining("Finished tasks: task-1, task-2") });
  expect(prompts).toHaveLength(2);
});

it("limits what it keeps and hands on", () => {
  const results = new TaskResults();
  for (let i = 0; i < 51; i++) results.add("y".repeat(40_000));
  expect(results.brief({ prompt: "p", use_results: ["task-1"] })).toHaveProperty("error");
  expect((results.brief({ prompt: "p", use_results: ["task-51"] }) as any).prompt).toContain("[cut: 10000 more characters]");
});
