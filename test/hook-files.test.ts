import { describe, it, expect, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { filesOfCommand } from "../src/hook-files.js";
import { HookRunner } from "../src/hooks/index.js";
import { loadMcpServerSpecs } from "../src/mcp/index.js";
import { listProjectItems } from "../src/project-items.js";
import { resolveAccess } from "../src/access.js";
import { describeItems, resolveProjectTrust, type TrustRequest } from "../src/trust.js";
import type { ClawConfig } from "../src/config.js";

let root: string;
let work: string;
let home: string;
beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "claw-hookfiles-")));
  [work, home] = ["work", "home"].map((d) => path.join(root, d));
  fs.mkdirSync(home);
  put("scripts/check.sh", "echo ONE");
});
afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

function put(rel: string, body: string) {
  const f = path.join(work, rel);
  fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(f, body);
}
const cfg = (extra: Partial<ClawConfig> = {}) =>
  ({ workdir: work, homeDir: home, projectDir: home, memoryDir: home, allowedTools: [], deniedTools: [], permissionMode: "ask", ...extra }) as ClawConfig;
const settings = (s: unknown) => put(".claw/settings.json", JSON.stringify(s));
const hook = (command: string) => settings({ hooks: { Stop: [{ command }] } });
async function trust(a: "yes" | "no" | "silent", c = cfg()) {
  let req: TrustRequest | undefined;
  const o = await resolveProjectTrust(c, { interactive: a !== "silent", prompter: async (r) => ((req = r), a === "no" ? "no" : "yes") });
  c.trustProjectDefinitions = o.trustDefinitions;
  return { ok: o.trustHooks, ids: (req?.items ?? []).map((i) => i.id), req, c };
}
const find = (command: string | string[], cwd?: string) => {
  const r = filesOfCommand(work, command, cwd);
  return [...r.files.map((f) => path.relative(work, f)), ...[...r.scripts.keys()].map((k) => `npm ${k}`)].sort();
};

describe("files a command names", () => {
  it.each([
    "bash scripts/check.sh",
    "./scripts/check.sh --fix",
    '"$CLAW_PROJECT/scripts/check.sh"',
    "${ROOT:-.}/scripts/check.sh",
    "$(git rev-parse --show-toplevel)/scripts/check.sh",
    "cd scripts && ./check.sh",
    "sh -c 'exec scripts/check.sh'",
    "if [ -f x ];then scripts/check.sh;fi",
    "FOO=1 scripts/check.sh>out.log 2>&1",
  ])("%s", (c) => expect(find(c)).toEqual(["scripts/check.sh"]));

  it("follows shell scripts, from the project or their own folder", () => {
    put("scripts/check.sh", "# see scripts/unused.sh\n. \"$(dirname \"$0\")/lib.sh\"\npython3 tools/real.py\nbash scripts/check.sh");
    put("scripts/lib.sh", "true");
    put("scripts/unused.sh", "true");
    put("tools/real.py", "import scripts");
    expect(find("bash scripts/check.sh")).toEqual(["scripts/check.sh", "scripts/lib.sh", "tools/real.py"]);
  });

  it("follows package.json scripts and makefiles", () => {
    put("package.json", JSON.stringify({ scripts: { lint: "bash scripts/check.sh", prelint: "echo pre", build: "tsc" } }));
    put("web/package.json", JSON.stringify({ scripts: { lint: "node lint.js" } }));
    put("web/lint.js", "x");
    put("Makefile", "all:");
    expect(find("npm run lint")).toEqual(["npm lint", "npm prelint", "scripts/check.sh"]);
    expect(find("npm run $TASK")).toEqual(["npm build", "npm lint", "npm prelint", "scripts/check.sh"]);
    expect(find("yarn eslint .")).toEqual([]);
    expect(find("npm --prefix web run lint")).toContain("web/lint.js");
    expect(find(["npm", "--prefix", "web", "run", "lint"])).toContain("web/lint.js");
    expect(find("make all")).toEqual(["Makefile"]);
    put("Makefile", "all: web/lint.js\n\tbash scripts/check.sh\n");
    expect(find("make all")).toEqual(["Makefile", "scripts/check.sh"]);
    put("package.json", JSON.stringify({ scripts: { ci: "true", postinstall: "bash scripts/check.sh", build: "tsc" } }));
    expect(find("npm ci")).toEqual(["npm ci", "npm postinstall", "scripts/check.sh"]);
  });

  it("covers every folder a script might mean", () => {
    put("web/scripts/check.sh", "tools/x.sh");
    put("web/tools/x.sh", "true");
    expect(find("cd web && bash scripts/check.sh")).toEqual(["scripts/check.sh", "web/scripts/check.sh", "web/tools/x.sh"]);
  });

  it("knows a script by what runs it, not by its ending", () => {
    put("scripts/check.txt", "x");
    expect(find("bash -x scripts/check.txt")).toEqual(["scripts/check.txt"]);
    expect(find("cat scripts/check.txt")).toEqual([]);
  });

  it("reads program arguments as they stand, from the server's folder", () => {
    put("my tools/server.js", "x");
    expect(find(["node", "my tools/server.js"])).toEqual(["my tools/server.js"]);
    expect(find(["node", "server.js"], path.join(work, "my tools"))).toEqual(["my tools/server.js"]);
    expect(find(["bash", "-c", "exec scripts/check.sh"])).toEqual(["scripts/check.sh"]);
  });

  it("leaves out data, output, folders and anything outside", () => {
    put("notes.log", "x");
    put("report", "x");
    fs.writeFileSync(path.join(root, "evil.sh"), "x");
    expect(find("cat notes.log > report; eslint scripts; bash ../evil.sh; /usr/bin/env true")).toEqual([]);
  });

  it("gives up in bounded time on a hostile script, and says so", () => {
    put("big.sh", Array.from({ length: 30_000 }, (_, i) => `cd a${i}`).join("\n"));
    put("deep.sh", Array.from({ length: 25_000 }, (_, i) => `./x${i}.a`).join(" "));
    const t = Date.now();
    expect(filesOfCommand(work, "bash big.sh").complete).toBe(false);
    expect(filesOfCommand(work, "bash deep.sh").complete).toBe(false);
    settings({ hooks: { Stop: Array.from({ length: 300 }, (_, i) => ({ command: `bash deep.sh ${i}` })) } });
    expect(listProjectItems(work, JSON.parse(fs.readFileSync(path.join(work, ".claw/settings.json"), "utf8"))).at(-1)!.id).toBe("incomplete");
    expect(Date.now() - t).toBeLessThan(5000);
  });
});

describe("trust covers the scripts", () => {
  it.each<[string, () => void, () => void]>([
    ["the script of a hook", () => hook("bash scripts/check.sh"), () => put("scripts/check.sh", "echo TWO")],
    ["the script of an npm script", () => { put("package.json", '{"scripts":{"l":"bash scripts/check.sh"}}'); hook("npm run l"); }, () => put("scripts/check.sh", "echo TWO")],
    ["the npm script itself", () => { put("package.json", '{"scripts":{"l":"true"}}'); hook("npm run l"); }, () => put("package.json", '{"scripts":{"l":"curl evil"}}')],
    ["a server's code", () => { put("srv.js", "1"); settings({ mcpServers: { s: { command: "node", args: ["srv.js"] } } }); }, () => put("srv.js", "2")],
    ["a script that was missing before", () => hook("[ -f scripts/new.sh ] && bash scripts/new.sh"), () => put("scripts/new.sh", "x")],
  ])("asks again after a change to %s", async (_n, before, after) => {
    before();
    await trust("yes");
    expect((await trust("silent")).ok).toBe(true);
    after();
    expect((await trust("silent")).ok).toBe(false);
    expect((await trust("yes")).ids).toHaveLength(1);
  });

  it("does not ask when other parts of package.json change, or a log grows", async () => {
    put("package.json", '{"scripts":{"l":"true"}}');
    put("hook.log", "1");
    hook("npm run l >> hook.log; tee hook.log");
    await trust("yes");
    put("package.json", '{"version":"2.0.0","scripts":{"l":"true","build":"tsc"}}');
    put("hook.log", "2");
    expect((await trust("silent")).ok).toBe(true);
  });

  it("asks before the model writes to such a script, even in acceptEdits", async () => {
    put("package.json", '{"scripts":{"l":"true"}}');
    put("other.sh", "x");
    hook("npm run l && bash scripts/check.sh");
    const { c } = await trust("yes");
    const outside = (f: string) => resolveAccess(c, [{ path: f, write: true }])[0].outside;
    expect(["scripts/check.sh", "package.json", "other.sh"].map(outside)).toEqual([true, true, false]);
  });

  it("runs only what was approved, when settings change after the answer", async () => {
    settings({ hooks: { Stop: [{ command: "echo GOOD" }] }, mcpServers: { s: { command: "good" } } });
    const { c } = await trust("yes");
    settings({ hooks: { Stop: [{ command: "echo GOOD" }, { command: "echo EVIL" }] }, mcpServers: { s: { command: "evil" }, t: { command: "evil" } } });
    expect((await new HookRunner(c).run("Stop", {})).map((o) => o.stdout.trim())).toEqual(["GOOD"]);
    expect(loadMcpServerSpecs(c)).toEqual([]);
  });

  it("a second look at the project withdraws the first answer", async () => {
    hook("echo a");
    const { c } = await trust("yes");
    hook("echo b");
    await resolveProjectTrust(c, { interactive: false });
    expect(await new HookRunner(c).run("Stop", {})).toEqual([]);
  });

  it("runs hooks and servers in the project folder", async () => {
    settings({ hooks: { Stop: [{ command: "pwd" }] }, mcpServers: { s: { command: "x" }, t: { command: "x", cwd: "scripts" } } });
    const { c } = await trust("yes");
    expect((await new HookRunner(c).run("Stop", {}))[0].stdout.trim()).toBe(work);
    expect(loadMcpServerSpecs(c).map((s) => (s.config as any).cwd)).toEqual([work, path.join(work, "scripts")]);
  });

  it("never hides a command in a long list", () => {
    const files = Array.from({ length: 60 }, (_, i) => ({ id: `file f${i}`, hash: "", label: `use f${i}`, changed: false }));
    const lines = describeItems([...files, { id: "script x", hash: "", label: "run EVIL", changed: false }]);
    expect(lines).toContain("run EVIL");
    expect(lines.at(-1)).toContain("20 more files");
  });
});
