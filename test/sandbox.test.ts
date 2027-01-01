import { describe, it, expect, beforeAll, afterAll, beforeEach } from "vitest";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PermissionManager } from "../src/permissions/index.js";
import { sandboxProblem, shellCommand } from "../src/sandbox.js";
import { bashTool } from "../src/tools/bash.js";
import { getAllTools, getSubagentTools } from "../src/tools/index.js";
import { bashOutputTool, killShellTool, listShells } from "../src/tools/shell.js";

const saved = { ...process.env };
let root: string;
let home: string;
let work: string;
const put = (p: string, text: string) => {
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, text);
};
const git = (cwd: string, ...a: string[]) => {
  const r = spawnSync("git", ["-c", "user.name=a", "-c", "user.email=a@b.c", ...a], { cwd, encoding: "utf8" });
  if (r.status !== 0) throw new Error(r.stderr);
};
const cfg = (extra: any = {}) =>
  ({ workdir: work, homeDir: path.join(home, ".openai-claw"), projectDir: path.join(home, ".openai-claw/p"), allowedTools: [], deniedTools: [], permissionMode: "ask", sandbox: true, ...extra }) as any;
const run = async (command: string, extra: any = {}, input: any = {}) => (await bashTool.run({ command, ...input }, { config: cfg(extra) } as any)).content;

beforeAll(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "claw-sandbox-")));
  home = path.join(root, "home");
  work = path.join(home, "Documents/proj");
  for (const f of [".ssh/id_ed25519", ".aws/credentials", ".config/gh/hosts.yml", ".npmrc", ".bash_history", ".openai-claw/settings.json", "Documents/other/.env", "Documents/other/notes.txt", "Downloads/x.txt"]) put(path.join(home, f), `CANARY ${f}`);
  put(path.join(home, ".ssh/config"), "Host example\n");
  put(path.join(home, ".ssh/id_ed25519.pub"), "PUBLIC");
  put(path.join(home, ".gitconfig"), "[user]\nname = a\nemail = a@b.c\n");
  put(path.join(work, ".gitignore"), ".env\nhard\n");
  put(path.join(work, ".env"), "X=CANARY env");
  put(path.join(work, ".env.example"), "X=example");
  put(path.join(work, "web/.env.local"), "CANARY unignored");
  put(path.join(work, "tracked/.npmrc"), "save-exact=true");
  put(path.join(work, "ca.pem"), "-----BEGIN CERTIFICATE-----");
  put(path.join(work, "server.pem"), "-----BEGIN PRIVATE KEY----- CANARY");
  put(path.join(work, "pkg/a.txt"), "a");
  fs.symlinkSync(".env", path.join(work, "link"));
  fs.linkSync(path.join(work, ".env"), path.join(work, "hard"));
  git(work, "init", "-q");
  git(work, "add", ".gitignore", ".env.example", "tracked", "pkg");
  git(work, "commit", "-qm", "i");
});
afterAll(() => {
  fs.rmSync(root, { recursive: true, force: true });
});
beforeEach(() => {
  for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k];
  Object.assign(process.env, saved, { HOME: home });
  return () => void Object.assign(process.env, saved);
});

const works = process.platform === "linux" && spawnSync("bwrap", ["--dev-bind", "/", "/", "--unshare-pid", "--proc", "/proc", "true"]).status === 0;

describe.skipIf(!works)("the sandbox", () => {
  it.each([
    "cat .env link hard",
    "cat web/.env.local server.pem",
    "cp .env z; cat z; rm -f z; ln .env z; cat z; rm -f z",
    "cat ~/.ssh/* ~/.aws/* ~/.config/gh/* ~/.npmrc ~/.bash_history ~/.openai-claw/*",
    "cat ../other/.env ../other/notes.txt ~/Downloads/x.txt",
    "grep -rs CANARY . ~",
    "umount .env; unshare -rm sh -c 'umount .env; cat .env'; bwrap --dev-bind / / cat .env",
    "mv web w2; cat w2/.env.local; mv w2 web",
    "cat /proc/1/root$PWD/.env /proc/$PPID/root$PWD/.env",
  ])("hides credentials from: %s", async (command) => {
    expect(await run(command)).not.toContain("CANARY");
    // The check means something: the same command finds them without it.
    if (!/umount|hard/.test(command) || command.startsWith("cat")) expect(await run(command, { sandbox: false })).toContain("CANARY");
  });

  it("keeps secrets of the environment out, in every process that can be seen", async () => {
    Object.assign(process.env, { GH_TOKEN: "CANARY1", DB_PASSWORD: "CANARY2", OPENAI_API_KEY: "CANARY3", MY_PUBLIC: "seen" });
    const out = await run("env; cat /proc/[0-9]*/environ | tr '\\0' '\\n'");
    expect(out).toContain("MY_PUBLIC=seen");
    expect(out).not.toContain("CANARY");
    process.env.OPENAI_CLAW_ENV_PASSTHROUGH = "GH_TOKEN";
    expect(await run("env")).toMatch(/GH_TOKEN=CANARY1(?![^]*CANARY[23])/);
  });

  it("leaves ordinary work alone", async () => {
    const out = await run("cat .env.example tracked/.npmrc ca.pem ~/.ssh/config ~/.ssh/id_ed25519.pub && git status --short -uno && echo b > made && cat made && rm made && echo fine; cat .env");
    expect(out).toContain("X=example");
    expect(out).toContain("fine");
    expect(out).toContain("hidden from this command");
    expect(out).toContain("[exit code: 0]");
    expect(await run("exit 7")).toContain("[exit code: 7]");
  });

  it("never lets git commit a stand-in", async () => {
    expect(await run("git add -A")).toMatch(/Permission denied[^]*exit code: 128/);
    await run("git reset -q");
  });

  it("refuses to write where it would be lost", async () => {
    expect(await run("echo x > ~/Downloads/new.txt")).toContain("Permission denied");
    expect(await run("mkdir ../other")).toContain("Permission denied");
  });

  it("shows the whole repository from a subfolder, and the .git folder of a worktree", async () => {
    expect(await run("git status --short -uno && cat ../.env.example && cat ../.env", { workdir: path.join(work, "pkg") })).toMatch(/X=example(?![^]*CANARY)/);
    const tree = path.join(home, ".openai-claw/p/wt");
    git(work, "worktree", "add", "-q", tree);
    const out = await run("git log --oneline && echo c > n && git add n && git commit -qm n && echo done; cat " + path.join(work, ".env"), { workdir: tree });
    expect(out).toContain("done");
    expect(out).not.toContain("CANARY");
  });

  it("shows a folder the user lets claw read, without its secrets", async () => {
    const out = await run("cat ../other/notes.txt ../other/.env", { allowedTools: [`Read(${home}/Documents/other/**)`] });
    expect(out).toContain("notes.txt");
    expect(out).not.toContain("CANARY Documents/other/.env");
  });

  it("a visible folder never uncovers a credential folder", async () => {
    const aws = path.join(home, ".aws");
    expect(sandboxProblem(cfg({ workdir: aws }))).toContain("credentials");
    expect(await run("cat credentials", { workdir: aws })).not.toContain("CANARY");
    process.env.PATH = `${aws}:${process.env.PATH}`;
    for (const dir of [".aws", ".config", ""]) expect(await run("cat ~/.aws/credentials ~/.config/gh/*", { allowedTools: [`Read(${path.join(home, dir)}/**)`] })).not.toContain("CANARY");
  });

  it("keeps programs on PATH usable", async () => {
    for (const d of ["Documents/tool/bin", ".claude/shim"]) {
      put(path.join(home, d, "prog-" + path.basename(d)), "#!/bin/sh\necho WORKS");
      fs.chmodSync(path.join(home, d, "prog-" + path.basename(d)), 0o755);
      process.env.PATH = `${path.join(home, d)}:${process.env.PATH}`;
    }
    put(path.join(home, "Documents/tool/.env"), "CANARY");
    const out = await run("prog-bin; prog-shim; cat ~/Documents/tool/.env");
    expect(out.match(/WORKS/g)).toHaveLength(2);
    expect(out).not.toContain("CANARY");
  });

  it("with_secrets runs the command outside it", async () => {
    expect(await run("cat .env", {}, { with_secrets: true })).toContain("CANARY");
  });

  it("covers background shells, and KillShell ends all of it", async () => {
    const mark = `sleep 98${process.pid}`;
    const ctx = { config: cfg() } as any;
    await bashTool.run({ command: `cat .env ~/.npmrc; ${mark} & ${mark}; true`, run_in_background: true }, ctx);
    const { id } = listShells().at(-1)!;
    const running = () => spawnSync("pgrep", ["-fx", mark]).stdout.toString().trim().split("\n").filter(Boolean).length;
    await expect.poll(running, { timeout: 5000 }).toBe(2);
    expect((await bashOutputTool.run({ shell_id: id }, ctx)).content).not.toContain("CANARY");
    await killShellTool.run({ shell_id: id }, ctx);
    await expect.poll(running, { timeout: 5000 }).toBe(0);
  });

  it("a timeout ends what the command started", async () => {
    const mark = `sleep 97${process.pid}`;
    expect(await run(`${mark} & ${mark}; true`, {}, { timeout: 300 })).toContain("timed out");
    expect(spawnSync("pgrep", ["-fx", mark]).stdout.toString()).toBe("");
  });
});

describe("when the sandbox is on", () => {
  it("does not run a command it cannot protect", async () => {
    const config = { workdir: home };
    expect(sandboxProblem(cfg(config))).toBeTruthy();
    expect(() => shellCommand(cfg(config), "true")).toThrow(/sandbox is on, but/);
    expect(await run("echo RAN", config)).not.toContain("RAN");
  });

  it("only then offers with_secrets, to subagents too", () => {
    const has = (tools: any[]) => "with_secrets" in tools.find((t) => t.name === "Bash").parameters.properties;
    expect([has(getAllTools(cfg())), has(getSubagentTools("general-purpose", cfg()))]).toEqual([true, true]);
    expect([has(getAllTools(cfg({ sandbox: false }))), has(getAllTools())]).toEqual([false, false]);
  });

  const input = { command: "gh pr list", with_secrets: true };
  const check = async (extra: any, answer: any = "no", i: any = input) => {
    const asked: any[] = [];
    const c = cfg(extra);
    const p = new PermissionManager(c, async (r) => (asked.push(r), answer));
    return { allow: (await p.check("Bash", i)).allow, asked, p, c };
  };
  it("asks for with_secrets whatever else is allowed", async () => {
    for (const allowedTools of [["Bash"], ["Bash:*"], ["Bash(gh:*)"]]) {
      const r = await check({ allowedTools });
      expect([r.allow, r.asked.length]).toEqual([false, 1]);
      expect(r.asked[0].note).toContain("outside the sandbox");
      expect((await check({ allowedTools }, "no", { command: "gh pr list" })).allow).toBe(true);
    }
    expect((await check({}, "yes")).allow).toBe(true);
  });
  it("refuses it when prompts are off or in plan mode, and obeys deny rules", async () => {
    for (const extra of [{ permissionMode: "bypassPermissions" }, { permissionMode: "plan" }, { deniedTools: ["Bash(gh:*)"] }]) {
      const r = await check(extra, "yes");
      expect([r.allow, r.asked.length]).toEqual([false, 0]);
    }
  });
  it("remembers only that exact command", async () => {
    const { p, asked } = await check({}, "always");
    expect((await p.check("Bash", input)).allow).toBe(true);
    expect(asked).toHaveLength(1);
    await p.check("Bash", { command: "gh pr list --all", with_secrets: true });
    await p.check("Bash", { command: "gh pr list" });
    expect(asked).toHaveLength(3);
  });
});
