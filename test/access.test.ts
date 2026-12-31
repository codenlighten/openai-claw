import { describe, it, expect, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { Agent } from "../src/agent.js";
import { PermissionManager, type PermissionAnswer } from "../src/permissions/index.js";
import { getAllTools } from "../src/tools/index.js";
import { isUnsupportedPathRule, realPath, resolveAccess, ruleCovers, ruleTouches } from "../src/access.js";
import { isSecretFile } from "../src/secrets.js";
import type { ClawConfig } from "../src/config.js";

let root: string, work: string, out: string;
const cfg = (extra: Partial<ClawConfig> = {}): ClawConfig =>
  ({
    workdir: work, homeDir: path.join(root, "home"), projectDir: path.join(root, "home"), memoryDir: path.join(root, "home", "memory"),
    model: "t", apiKey: "x", allowedTools: [], deniedTools: [], contextWindow: 1e6, compactThreshold: 0.9,
    permissionMode: "ask", maxTurns: 9, maxToolResultChars: 5e4, models: {}, ...extra,
  }) as ClawConfig;

beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "claw-access-")));
  work = path.join(root, "work");
  out = path.join(root, "out");
  for (const d of [path.join(work, ".git", "hooks"), out, path.join(root, "home", "memory")]) fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(path.join(out, "secret.txt"), "TOPSECRET");
  fs.writeFileSync(path.join(work, "ok.txt"), "fine");
  fs.symlinkSync(out, path.join(work, "link"));
  fs.symlinkSync(path.join(out, "secret.txt"), path.join(work, "notes.txt"));
  fs.symlinkSync(path.join(out, "made-by-write"), path.join(work, "dangling"));
});
afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

/** Run tool calls through the real agent loop, answering every prompt the same way. */
async function run(calls: [string, any][], config = cfg(), answer: PermissionAnswer = "no", manager?: PermissionManager) {
  const asked: string[] = [];
  let open = 0;
  let overlapped = false;
  const pm = manager ?? new PermissionManager(config, async (req) => {
    overlapped ||= open++ > 0;
    asked.push(req.key);
    await new Promise((r) => setTimeout(r, 5));
    open--;
    return answer;
  });
  let sent = false;
  const agent = new Agent({
    config,
    tools: getAllTools(config),
    systemPrompt: "s",
    permissionCheck: (t, i, m) => pm.check(t, i, m),
    client: {
      complete: async () => {
        if (sent) return { content: "done", tool_calls: [], finish_reason: "stop" };
        sent = true;
        return {
          content: null,
          finish_reason: "tool_calls",
          tool_calls: calls.map(([name, input], i) => ({ id: `c${i}`, type: "function" as const, function: { name, arguments: JSON.stringify(input) } })),
        };
      },
    },
  });
  agent.pushUser("go");
  await agent.run(() => {});
  return { asked, overlapped, results: agent.conversation.filter((m) => m.role === "tool").map((m) => String(m.content)) };
}

describe("reading outside the project", () => {
  const cases = (): [string, any, string][] => [
    ["Read", { file_path: path.join(out, "secret.txt") }, "secret.txt"],
    ["Read", { file_path: "../out/secret.txt" }, "secret.txt"],
    ["Read", { file_path: "notes.txt" }, "secret.txt"],
    ["Read", { file_path: "link/secret.txt" }, "secret.txt"],
    ["LS", { path: "link" }, "**"],
    ["Grep", { pattern: "TOP", path: "link", output_mode: "content" }, "**"],
    ["Grep", { pattern: "TOP", path: out, output_mode: "content" }, "**"],
    ["Glob", { pattern: "../out/*" }, "**"],
    ["Glob", { pattern: "{ok.txt,../out/*}" }, "**"],
    ["Glob", { pattern: "*", path: out }, "**"],
  ];

  it.each(["ask", "acceptEdits", "plan"] as const)("asks in %s mode, naming the real place", async (permissionMode) => {
    for (const [tool, input, end] of cases()) {
      const r = await run([[tool, input]], cfg({ permissionMode }));
      expect(r.asked, `${tool} ${JSON.stringify(input)}`).toEqual([`Read(${path.join(out, end)})`]);
      expect(r.results[0]).toContain("Permission denied");
      expect(r.results[0]).not.toContain("TOPSECRET");
    }
  });

  it("works once allowed", async () => {
    for (const [tool, input] of cases()) {
      expect((await run([[tool, input]], cfg(), "yes")).results[0], tool).toMatch(/TOPSECRET|secret\.txt/);
    }
  });

  it("never asks inside the project or claw's own memory", async () => {
    const memory = path.join(root, "home", "memory");
    const r = await run([
      ["Read", { file_path: "ok.txt" }],
      ["LS", { path: "." }],
      ["Glob", { pattern: "**/*.txt" }],
      ["Grep", { pattern: "fine" }],
      ["LS", { path: memory }],
    ]);
    expect(r.asked).toEqual([]);
    expect(r.results.join()).not.toContain("Permission denied");
  });

  it.each(["@(..)/out/*", "[.][.]/out/*", "l*/*", "**/secret*"])("glob %s does not list outside files", async (pattern) => {
    const r = await run([["Glob", { pattern }]]);
    expect(r.results[0]).not.toContain("secret.txt");
  });
});

describe("secret files inside the project", () => {
  beforeEach(() => {
    fs.writeFileSync(path.join(work, ".env"), "K=TOPSECRET");
    fs.writeFileSync(path.join(work, ".env.example"), "K=TOPSECRET");
    fs.writeFileSync(path.join(work, "Server.KEY"), "TOPSECRET");
    fs.writeFileSync(path.join(work, "secrets.json"), '{"k":"TOPSECRET"}');
    fs.symlinkSync(".env", path.join(work, "settings.txt"));
  });

  it("ask before a read, by any name, and even with a folder rule", async () => {
    for (const [tool, input, real] of [
      ["Read", { file_path: ".env" }, ".env"],
      ["Read", { file_path: "settings.txt" }, ".env"],
      ["Read", { file_path: "Server.KEY" }, "Server.KEY"],
      ["Grep", { pattern: "TOP", path: ".env", output_mode: "content" }, ".env"],
    ] as const) {
      for (const extra of [{}, { permissionMode: "plan" as const }, { allowedTools: ["Read", `Read(${work}/**)`, "Read(/**)", "Read(**)"] }]) {
        const r = await run([[tool, input]], cfg(extra));
        expect(r.asked, `${tool} ${JSON.stringify(input)}`).toEqual([`Read(${path.join(work, real)})`]);
        expect(r.results[0]).not.toContain("TOPSECRET");
      }
      const allowed = await run([[tool, input]], cfg({ allowedTools: [`Read(${path.join(work, real)})`] }));
      expect(allowed.asked).toEqual([]);
      expect(allowed.results[0]).toContain("TOPSECRET");
    }
    expect((await run([["Read", { file_path: ".env.example" }]])).asked).toEqual([]);
  });

  it.each([
    {},
    { glob: ".env" },
    { glob: "*.{json,KEY}" },
    { type: "json" },
    { glob: "**/secrets*", "-i": true },
  ])("stay out of a project search with %j", async (extra) => {
    const r = await run([["Grep", { pattern: "TOPSECRET", output_mode: "content", ...extra }]]);
    expect(r.asked).toEqual([]);
    expect(r.results[0]).toBe("(no matches)");
  });

  it("leave the shared templates searchable, and skip every other .env file", async () => {
    const names = ["example", "EXAMPLE", "sample", "template", "dist", "defaults", "e", "exampl", "examples", "local", "production", "d", "de", "dis", "example.local"];
    for (const n of names) fs.writeFileSync(path.join(work, `.env.${n}`), "K=TOPSECRET");
    const r = await run([["Grep", { pattern: "TOPSECRET", output_mode: "files_with_matches", glob: ".env*" }]]);
    const found = r.results[0].split("\n").map((l) => path.basename(l)).filter((l) => l.startsWith(".env")).sort();
    expect(found).toEqual(fs.readdirSync(work).filter((n) => n.startsWith(".env") && !isSecretFile(n)).sort());
    expect(found).toContain(".env.example");
  });

  it("are recognised by name", () => {
    for (const f of [".env", ".env.production", "a/ID_RSA", "id_ed25519.bak", ".npmrc", "x.pem", ".aws/credentials"]) expect(isSecretFile(f), f).toBe(true);
    for (const f of [".env.example", "id_rsa.pub", "environment.ts", "keys.ts", "monkey.txt", "credentials.ts"]) expect(isSecretFile(f), f).toBe(false);
  });
});

describe("writing", () => {
  it.each([
    ["an outside path", "../out/new"],
    ["an outside path through a link", "link/new"],
    ["the target of a dangling link", "dangling"],
    ["a git hook", ".git/hooks/pre-commit"],
    ["claw's project settings", ".claw/settings.json"],
  ])("asks before %s even in acceptEdits mode or with a bare Write rule", async (_n, file_path) => {
    for (const extra of [{ permissionMode: "acceptEdits" as const }, { allowedTools: ["Write"] }]) {
      const r = await run([["Write", { file_path, content: "x" }]], cfg(extra));
      expect(r.asked).toEqual([`Write(${realPath(path.join(work, file_path))})`]);
      expect(r.results[0]).toContain("Permission denied");
    }
    expect(fs.existsSync(path.join(out, "made-by-write"))).toBe(false);
  });

  it("stays silent for project files in acceptEdits mode", async () => {
    const r = await run([["Write", { file_path: "src/a.ts", content: "x" }]], cfg({ permissionMode: "acceptEdits" }));
    expect(r.asked).toEqual([]);
    expect(fs.readFileSync(path.join(work, "src/a.ts"), "utf8")).toBe("x");
  });

  it("is refused in plan mode without asking", async () => {
    const r = await run([["Write", { file_path: "../out/new", content: "x" }]], cfg({ permissionMode: "plan" }), "yes");
    expect(r.asked).toEqual([]);
    expect(r.results[0]).toContain("plan mode");
  });
});

it("asks for .claw settings under another name, when .claw is a link", async () => {
  fs.mkdirSync(path.join(work, "conf"));
  fs.symlinkSync("conf", path.join(work, ".claw"));
  for (const file_path of [".claw/settings.json", "conf/settings.json"]) {
    const r = await run([["Write", { file_path, content: "x" }]], cfg({ permissionMode: "acceptEdits" }));
    expect(r.asked, file_path).toHaveLength(1);
  }
});

it("refuses when a link is swapped while the question is open", async () => {
  fs.mkdirSync(path.join(root, "other"));
  fs.writeFileSync(path.join(root, "other", "secret.txt"), "OTHERSECRET");
  const config = cfg();
  const pm = new PermissionManager(config, async () => {
    fs.rmSync(path.join(work, "link"));
    fs.symlinkSync(path.join(root, "other"), path.join(work, "link"));
    return "yes";
  });
  const r = await run([["Read", { file_path: "link/secret.txt" }]], config, "yes", pm);
  expect(r.results[0]).toContain("led somewhere else");
});

describe("parallel calls", () => {
  it("ask one at a time, and one 'always' answers for the rest", async () => {
    const reads: [string, any][] = [1, 2, 3].map(() => ["Read", { file_path: "../out/secret.txt" }]);
    const once = await run(reads, cfg(), "yes");
    expect(once.asked).toHaveLength(3);
    expect(once.overlapped).toBe(false);
    const always = await run(reads, cfg(), "always");
    expect(always.asked).toHaveLength(1);
    expect(always.results.every((r) => r.includes("TOPSECRET"))).toBe(true);
  });
});

describe("path rules", () => {
  const at = (p: string, tree = false, write = false) => ({ path: p, tree, write, outside: true });

  it("cover exactly what they say", () => {
    expect(ruleCovers("Read(/a/**)", at("/a/b/c"))).toBe(true);
    expect(ruleCovers("Read(/a/**)", at("/a", true))).toBe(true);
    expect(ruleCovers("Read(/a/**)", at("/ab/c"))).toBe(false);
    expect(ruleCovers("Read(/a/b)", at("/a/b"))).toBe(true);
    expect(ruleCovers("Read(/a/b)", at("/a/b", true))).toBe(false);
    expect(ruleCovers("Read(/a/**)", at("/a/b", false, true))).toBe(false);
    expect(ruleCovers("Edit(/a/**)", at("/a/b", false, true))).toBe(true);
    expect(ruleCovers("Read(**)", at("/etc/passwd"))).toBe(true);
    expect(ruleCovers("Read(~/x/**)", at(realPath(path.join(os.homedir(), "x/y"))))).toBe(true);
    for (const rule of ["Read", "Read(a/**)", "Read()", "Bash(/a/**)"]) expect(ruleCovers(rule, at("/a/b")), rule).toBe(false);
  });

  it("deny a search that would include the denied place", async () => {
    expect(ruleTouches("Read(/a/b)", at("/a", true), "/w")).toBe(true);
    expect(ruleTouches("Read(/a/b)", at("/a"), "/w")).toBe(false);
    expect(ruleTouches("Read(.env)", at("/w/.env"), "/w")).toBe(true);
    for (const [rule, bad] of [["Read(*.pem)", true], ["Read()", true], ["Read(a/**)", false], ["Read(**)", false], ["Bash(rm:*)", false]] as const) {
      expect(isUnsupportedPathRule(rule), rule).toBe(bad);
    }
    const deniedTools = [`Read(${work}/private/**)`];
    fs.mkdirSync(path.join(work, "private"));
    fs.writeFileSync(path.join(work, "private", "k"), "TOPSECRET");
    const r = await run([["Read", { file_path: "private/k" }], ["Grep", { pattern: "TOP" }], ["Read", { file_path: "ok.txt" }]], cfg({ deniedTools }));
    expect(r.results[0]).toContain("denied by config");
    expect(r.results[1]).toContain("denied by config");
    expect(r.results[2]).toContain("fine");
    fs.symlinkSync("private", path.join(work, "alias"));
    expect((await run([["Glob", { pattern: "alias*/k" }]], cfg({ deniedTools: [`Read(${work}/private/k)`] }))).results[0]).not.toMatch(/alias\/k/);
  });

  it("apply a bare deny to tools that never used to ask", async () => {
    expect((await run([["Read", { file_path: "ok.txt" }]], cfg({ deniedTools: ["Read"] }))).results[0]).toContain("denied by config");
  });

  it("'save' stores the rule that was shown", async () => {
    await run([["Read", { file_path: "../out/secret.txt" }]], cfg(), "save");
    const settings = JSON.parse(fs.readFileSync(path.join(root, "home", "settings.json"), "utf8"));
    expect(settings.allowedTools).toEqual([`Read(${out}/secret.txt)`]);
  });
});

it("judges a worktree by its own folder", () => {
  const other = { ...cfg(), workdir: out };
  expect(resolveAccess(other, [{ path: "secret.txt" }])[0].outside).toBe(false);
  expect(resolveAccess(other, [{ path: path.join(work, "ok.txt") }])[0].outside).toBe(true);
});
