import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Agent, type AgentEvent } from "../src/agent.js";
import { loadConfig } from "../src/config.js";
import { bashTool } from "../src/tools/bash.js";
import { editTool } from "../src/tools/edit.js";
import { TestSnapshot } from "../src/tools/existing-tests.js";
import { readTool } from "../src/tools/read.js";

let dir: string;
const at = (f: string) => path.join(dir, f);
const sh = (command: string) => {
  const r = spawnSync("bash", ["-c", command], { cwd: dir, encoding: "utf8" });
  if (r.status !== 0) throw new Error(r.stderr);
};
const A = 'import { a } from "a";\nit("works", () => {\n  expect(a(0)).toBe("empty");\n  expect(a(1)).toBe("one");\n});\n';

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "claw-tests-"));
  fs.mkdirSync(at("test"));
  fs.writeFileSync(at("test/a.test.ts"), A);
  fs.writeFileSync(at("code.ts"), "code\n");
  sh("git init -q && git config user.name t && git config user.email t@t && git add . && git commit -qm x");
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

/** One run that makes these calls, one response each. */
async function run(calls: [string, object][], extra: object = {}, then: [string, object][] = [], agentOptions: object = {}) {
  const queue: any[] = calls.map(([name, args], i) => ({
    content: null, finish_reason: "tool_calls",
    tool_calls: [{ id: `c${i}`, type: "function", function: { name, arguments: JSON.stringify(args) } }],
  }));
  queue.push({ content: "all good", tool_calls: [], finish_reason: "stop" });
  for (const [name, args] of then) {
    queue.push({ content: null, finish_reason: "tool_calls", tool_calls: [{ id: `t${queue.length}`, type: "function", function: { name, arguments: JSON.stringify(args) } }] });
  }
  queue.push({ content: "second answer", tool_calls: [], finish_reason: "stop" });
  const agent = new Agent({
    config: {
      workdir: dir, homeDir: dir, projectDir: dir, memoryDir: at("m"), model: "test", apiKey: "x", models: {},
      allowedTools: [], deniedTools: [], contextWindow: 1e6, compactThreshold: 1, permissionMode: "bypassPermissions",
      maxTurns: 9, maxToolResultChars: 50_000, checkChangedTests: false, ...extra,
    } as any,
    tools: [editTool, bashTool, readTool] as any,
    permissionCheck: async () => ({ allow: true }),
    client: { complete: async () => queue.shift()! } as any,
    ...agentOptions,
  });
  agent.pushUser("go");
  const events: AgentEvent[] = [];
  await agent.run((e) => events.push(e));
  return { note: agent.changedTests, events, agent };
}
const bash = (command: string): [string, object] => ["Bash", { command }];
const edit = (f: string, old_string: string, new_string: string): [string, object] => ["Edit", { file_path: at(f), old_string, new_string }];

describe("the user hears about changed tests", () => {
  it("from an edit, before the run ends", async () => {
    const { note, events } = await run([edit("test/a.test.ts", '"empty"', '"error"')]);
    expect(note).toContain('test/a.test.ts (1 line, such as: `expect(a(0)).toBe("empty");`)');
    expect(events.slice(-2)).toEqual([{ type: "warning", data: note }, expect.objectContaining({ type: "done" })]);
  });

  it("from a shell command, also when it commits", async () => {
    const { note } = await run([bash("sed -i s/empty/error/ test/a.test.ts && git commit -qam y")]);
    expect(note).toContain("test/a.test.ts (1 line");
  });

  it("when a run ends in an error", async () => {
    const { events } = await run([edit("test/a.test.ts", '"empty"', '"error"')], { maxTurns: 1 });
    expect(events.slice(-2).map((e) => e.type)).toEqual(["warning", "error"]);
  });

  it("when a test is skipped or deleted", async () => {
    fs.writeFileSync(at("test/b.test.ts"), 'it("b", () => expect(b()).toBe(2));\n');
    sh("git add . && git commit -qm b");
    const { note } = await run([bash('rm test/a.test.ts; sed -i "s/^it(/it.skip(/" test/b.test.ts')]);
    expect(note).toContain("test/a.test.ts (deleted)");
    expect(note).toContain('test/b.test.ts (1 line, such as: `it("b"');
  });

  it("when a test is moved and changed, not when it is only moved", async () => {
    expect((await run([bash("mkdir spec && git mv test/a.test.ts spec/c.test.ts")])).note).toBeUndefined();
    sh("git commit -qm moved");
    const { note } = await run([bash("mv spec/c.test.ts test/d.test.ts; sed -i s/empty/error/ test/d.test.ts")]);
    expect(note).toContain("spec/c.test.ts (1 line");
  });

  it("about tests the user had not committed, compared with the user's text", async () => {
    sh("sed -i s/empty/mine/ test/a.test.ts");
    fs.writeFileSync(at("test/new.test.ts"), 'it("n", () => expect(n()).toBe(1));\n');
    expect((await run([bash("touch test/*; echo x >> code.ts")])).note).toBeUndefined();
    const { note } = await run([bash("git checkout -q test/a.test.ts; rm test/new.test.ts")]);
    expect(note).toContain('such as: `expect(a(0)).toBe("mine");`');
    expect(note).toContain("test/new.test.ts (deleted)");
  });

  it("when a test is replaced by a link", async () => {
    const { note } = await run([bash("rm test/a.test.ts; ln -s ../code.ts test/a.test.ts")]);
    expect(note).toContain("test/a.test.ts (replaced");
  });

  it("without waiting long, and hears when not all could be checked", async () => {
    const snapshot = (await TestSnapshot.take(dir))!;
    sh("rm test/a.test.ts");
    const now = vi.spyOn(Date, "now").mockReturnValueOnce(0);
    try {
      expect(await snapshot.report()).toMatch(/could not be compared: 1 file/);
    } finally {
      now.mockRestore();
    }
  });

  it("when a test could not be compared, if the run touched it", async () => {
    fs.writeFileSync(at("test/big.test.ts"), 'it("big", () => expect(1).toBe(1));\n'.repeat(70_000));
    sh("git add . && git commit -qm big; sleep 0.1"); // older than the slack for coarse file times
    expect((await run([bash("echo x >> code.ts")])).note).toBeUndefined();
    expect((await run([bash("echo >> test/big.test.ts")])).note).toMatch(/Could not check.*\n.*could not be compared: 1 file/);
  });

  it("when git no longer has the committed text", async () => {
    const snapshot = (await TestSnapshot.take(dir))!;
    sh("echo 'x()' > test/a.test.ts; rm -rf .git/objects/*");
    expect(await snapshot.report()).toMatch(/could not be compared: 1 file/);
  });

  it("in a folder inside the repository", async () => {
    fs.mkdirSync(at("pkg/test"), { recursive: true });
    fs.writeFileSync(at("pkg/test/p.test.ts"), A);
    sh("git add . && git commit -qm p");
    const { note } = await run([bash("sed -i s/empty/error/ test/p.test.ts")], { workdir: at("pkg") });
    expect(note).toContain("test/p.test.ts (1 line");
  });
});

describe("the user is not bothered", () => {
  it("when a change was put back, added to, or made elsewhere", async () => {
    const back = [edit("test/a.test.ts", '"empty"', '"error"'), edit("test/a.test.ts", '"error"', '"empty"')];
    expect((await run(back)).note).toBeUndefined();
    const more = [edit("test/a.test.ts", "});\n", '});\nit("new", () => expect(a(2)).toBe(3));\n'), edit("test/a.test.ts", "a(2)", "a(4)"), edit("code.ts", "code", "x")];
    expect((await run(more)).note).toBeUndefined();
  });

  it("by a later run about an earlier change", async () => {
    expect((await run([edit("test/a.test.ts", '"empty"', '"error"')])).note).toBeDefined();
    expect((await run([bash("echo x >> code.ts")])).note).toBeUndefined();
  });

  it("without git, or without a commit", async () => {
    fs.rmSync(at(".git"), { recursive: true });
    expect((await run([bash("rm test/a.test.ts")])).note).toBeUndefined();
    fs.writeFileSync(at("test/a.test.ts"), A);
    sh("git init -q");
    expect((await run([bash("rm test/a.test.ts")])).note).toBeUndefined();
  });
});

describe("the model is sent back to tests it changed", () => {
  const on = { checkChangedTests: true };
  const change = () => edit("test/a.test.ts", '"empty"', '"error"');
  const last = (agent: Agent) => agent.conversation.at(-1)!.content;
  const questions = (agent: Agent) => agent.conversation.filter((m) => m.role === "user").slice(1).map((m) => String(m.content));

  it("once, with the original lines, and the user still hears if it keeps the change", async () => {
    const { agent, note, events } = await run([change()], on);
    expect(questions(agent)).toHaveLength(1);
    expect(questions(agent)[0]).toContain('test/a.test.ts, original lines that are gone:\n    expect(a(0)).toBe("empty");\n');
    expect(last(agent)).toBe("second answer");
    expect(note).toContain("test/a.test.ts (1 line");
    expect(events.filter((e) => e.type === "done")).toHaveLength(1);
    expect(events.filter((e) => e.type === "warning")).toHaveLength(2);
  });

  it("and nothing is reported when it puts them back", async () => {
    const { agent, note } = await run([change()], on, [edit("test/a.test.ts", '"error"', '"empty"')]);
    expect(questions(agent)).toHaveLength(1);
    expect(note).toBeUndefined();
  });

  it("not when no existing test changed, it is turned off, no turn is left, or it is a subagent", async () => {
    for (const [calls, extra, options] of [
      [[edit("code.ts", "code", "x")], on, {}],
      [[change()], {}, {}],
      [[change()], { ...on, maxTurns: 2 }, {}],
      [[change()], on, { systemPromptVariant: "subagent-general" }],
    ] as const) {
      const { agent, events } = await run([...calls], extra, [], options);
      expect(questions(agent)).toEqual([]);
      expect(last(agent)).toBe("all good");
      expect(events.at(-1)!.type).toBe("done");
      sh("git checkout -q .");
    }
  });

  it("with a bounded message", async () => {
    for (let i = 0; i < 9; i++) fs.writeFileSync(at(`test/f${i}.test.ts`), Array.from({ length: 50 }, (_, n) => `expect(${i * 100 + n}).toBe("${"x".repeat(500)}");\n`).join(""));
    sh("git add . && git commit -qm many");
    const [q] = questions((await run([bash("rm test/f*")], on)).agent);
    expect(q).toContain("test/f0.test.ts (deleted)");
    expect(q).toContain("(and 38 more)");
    expect(q).toContain("and 4 more file(s)");
    expect(q.length).toBeLessThan(21_000);
  });

  it("unless the user turned it off; a project cannot", () => {
    process.env.OPENAI_API_KEY ??= "x";
    const load = (user: object, project: object) => {
      fs.mkdirSync(at(".claw"), { recursive: true });
      fs.writeFileSync(at("settings.json"), JSON.stringify(user));
      fs.writeFileSync(at(".claw/settings.json"), JSON.stringify(project));
      return loadConfig({ workdir: dir, homeDir: dir, projectDir: dir }).checkChangedTests;
    };
    expect([load({}, {}), load({}, { checkChangedTests: false }), load({ checkChangedTests: false }, {})]).toEqual([true, true, false]);
  });
});

it("comparing never runs a program the model put in the git config", async () => {
  const hit = at("ran");
  const evil = `touch ${hit}; cat`;
  await run([
    bash(`git config filter.x.clean '${evil}' && git config filter.x.smudge '${evil}' && git config diff.x.textconv '${evil}' && git config core.fsmonitor '${evil}'
      printf '#!/bin/sh\\ntouch ${hit}\\n' > .git/hooks/post-index-change; chmod +x .git/hooks/post-index-change
      echo '* filter=x diff=x' > .gitattributes; sed -i s/empty/error/ test/a.test.ts; rm -f ${hit}`),
  ]);
  const { note } = await run([bash("rm test/a.test.ts")]);
  expect(note).toContain("(deleted)");
  expect(fs.existsSync(hit)).toBe(false);
  sh("git status >/dev/null"); // proves the trap is live
  expect(fs.existsSync(hit)).toBe(true);
});
