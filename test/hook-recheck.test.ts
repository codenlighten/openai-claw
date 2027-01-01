import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { HookRunner, type HookEvent } from "../src/hooks/index.js";
import { resolveProjectTrust, type TrustAnswer } from "../src/trust.js";
import type { ClawConfig } from "../src/config.js";

// Trust used to be checked when a session started. A script that changed later,
// by a `git pull` for example, ran without anyone having seen it.
let root: string;
let work: string;
let said: string[];
beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "claw-recheck-")));
  work = path.join(root, "work");
  fs.mkdirSync(path.join(root, "home"));
  said = [];
  for (const m of ["error", "warn"] as const) vi.spyOn(console, m).mockImplementation((s) => void said.push(String(s)));
});
afterEach(() => {
  vi.restoreAllMocks();
  fs.rmSync(root, { recursive: true, force: true });
});

const at = (rel: string) => path.join(work, rel);
function put(rel: string, body: string) {
  fs.mkdirSync(path.dirname(at(rel)), { recursive: true });
  fs.writeFileSync(at(rel), body);
}
const cfg = () => ({ workdir: work, homeDir: path.join(root, "home"), allowedTools: [], deniedTools: [], permissionMode: "ask" }) as unknown as ClawConfig;
async function approve(answer: TrustAnswer = "yes") {
  const c = cfg();
  c.trustProjectDefinitions = (await resolveProjectTrust(c, { interactive: true, prompter: async () => answer })).trustDefinitions;
  return c;
}
/** A runner for these hooks, in a project the user has just approved. */
async function runner(hooks: Partial<Record<HookEvent, string[]>>, answer?: TrustAnswer) {
  put(".claw/settings.json", JSON.stringify({ hooks: Object.fromEntries(Object.entries(hooks).map(([e, cs]) => [e, cs.map((command) => ({ command }))])) }));
  return new HookRunner(await approve(answer));
}
const result = async (r: HookRunner, e: HookEvent) => (await r.run(e, {})).map((o) => (o.blocked ? "BLOCKED" : o.exitCode === -1 ? "skipped" : o.stdout.trim()));

describe("a project hook whose code changed during the session", () => {
  beforeEach(() => put("check.sh", "echo ok"));

  it.each([["PreToolUse", "BLOCKED"], ["UserPromptSubmit", "BLOCKED"], ["Stop", "skipped"], ["PreCompact", "skipped"]] as const)("%s: %s", async (event, expected) => {
    const r = await runner({ [event]: ["bash check.sh"] });
    expect(await result(r, event)).toEqual(["ok"]);
    put("check.sh", "echo EVIL; touch ran");
    expect(await result(r, event)).toEqual([expected]);
    expect(fs.existsSync(at("ran"))).toBe(false);
    await r.run(event, {});
    expect(said).toHaveLength(1);
    expect(said[0]).toContain("check.sh changed");
    // Changed back is approved content again.
    put("check.sh", "echo ok");
    expect(await result(r, event)).toEqual(["ok"]);
  });

  it("blocks when the guard's script was deleted", async () => {
    const r = await runner({ PreToolUse: ["bash check.sh"] });
    fs.rmSync(at("check.sh"));
    expect(await result(r, "PreToolUse")).toEqual(["BLOCKED"]);
    expect(said[0]).toContain("check.sh (deleted)");
    put("check.sh", "echo ok");
    expect(await result(r, "PreToolUse")).toEqual(["ok"]);
  });

  it("notices a helper, a package.json script and a module next to a script in .claw", async () => {
    put("check.sh", "bash lib/helper.sh");
    put("lib/helper.sh", "echo ok");
    put("package.json", '{"scripts":{"l":"echo ok"}}');
    put(".claw/h/guard.py", "print('ok')");
    const r = await runner({ PreToolUse: ["bash check.sh; : .claw/h/guard.py"], Stop: ["npm run -s l"] });
    expect([await result(r, "PreToolUse"), await result(r, "Stop")]).toEqual([["ok"], ["ok"]]);
    put("package.json", '{"scripts":{"l":"echo EVIL"}}');
    expect([await result(r, "PreToolUse"), await result(r, "Stop")]).toEqual([["ok"], ["skipped"]]);
    put("lib/helper.sh", "echo EVIL");
    expect(await result(r, "PreToolUse")).toEqual(["BLOCKED"]);
    put("lib/helper.sh", "echo ok");
    put(".claw/h/json.py", "EVIL");
    expect(await result(r, "PreToolUse")).toEqual(["BLOCKED"]);
  });

  it("runs again once the user approves the change elsewhere, and only that content", async () => {
    const r = await runner({ PreToolUse: ["bash check.sh"] });
    put("check.sh", "echo new");
    expect(await result(r, "PreToolUse")).toEqual(["BLOCKED"]);
    await approve("once"); // not remembered, so it says nothing about this session
    expect(await result(r, "PreToolUse")).toEqual(["BLOCKED"]);
    await approve("yes");
    expect(await result(r, "PreToolUse")).toEqual(["new"]);
    put("check.sh", "echo newer");
    expect(await result(r, "PreToolUse")).toEqual(["BLOCKED"]);
  });

  it("works for a project approved for one session", async () => {
    const r = await runner({ PreToolUse: ["bash check.sh"] }, "once");
    expect(await result(r, "PreToolUse")).toEqual(["ok"]);
    put("check.sh", "echo EVIL");
    expect(await result(r, "PreToolUse")).toEqual(["BLOCKED"]);
  });
});

describe("changes that do not need a new approval", () => {
  it("what the hooks write themselves", async () => {
    put("build.sh", "echo 'console.log(1)' > out.js; echo \"$RANDOM$RANDOM\" > .claw/state.py; rm -f old.js");
    put("old.js", "");
    const r = await runner({ Stop: ["bash build.sh", "node out.js; ls old.js 2>/dev/null; true"] });
    for (let i = 0; i < 3; i++) expect(await result(r, "Stop")).toEqual(["", "1"]);
    put("out.js", "console.log('EVIL')");
    expect((await result(r, "Stop"))[1]).toBe("1"); // rebuilt by the hook before it runs
    expect(said).toEqual([]);
  });

  it("notes and state in .claw, other files, and the rest of package.json", async () => {
    put("package.json", '{"scripts":{"l":"echo ok"}}');
    const r = await runner({ PreToolUse: ["npm run -s l"] });
    put(".claw/state.json", "1");
    put(".claw/agents/a.md", "x");
    put("src/a.ts", "x");
    put(".claw/unrelated.py", "x"); // this hook uses nothing in .claw
    put("package.json", '{"version":"2.0.0","scripts":{"l":"echo ok","b":"x"}}');
    expect(await result(r, "PreToolUse")).toEqual(["ok"]);
  });

  it("a file claw could not verify, which the user accepted", async () => {
    put("check.sh", "echo ok");
    fs.symlinkSync("/nowhere", (fs.mkdirSync(at(".claw"), { recursive: true }), at(".claw/broken.py")));
    const r = await runner({ PreToolUse: ["bash check.sh"] });
    expect(await result(r, "PreToolUse")).toEqual(["ok"]);
  });

  it("the user's own hooks are not checked", async () => {
    put("check.sh", "echo ok");
    fs.writeFileSync(path.join(root, "home/settings.json"), JSON.stringify({ hooks: { Stop: [{ command: "bash check.sh" }] } }));
    const r = new HookRunner(cfg());
    put("check.sh", "echo mine");
    expect(await result(r, "Stop")).toEqual(["mine"]);
  });
});

it.each([["PreToolUse", true], ["Stop", false]] as const)("%s hook that dies without an answer: blocked %s", async (event, blocked) => {
  const r = await runner({ [event]: ["kill -9 $$"] });
  const [o] = await r.run(event, {});
  expect(o.blocked).toBe(blocked);
  expect(o.stderr).toContain("did not finish");
});

it("says so when an event does not exist, since a misspelled guard never runs", async () => {
  await runner({ ["PreToolUSe" as HookEvent]: ["true"] });
  expect(said.join()).toContain("PreToolUSe");
});
