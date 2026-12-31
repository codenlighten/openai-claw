import { describe, it, expect, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { heldProjectBaseURL, loadEnvFiles } from "../src/env.js";

let tmp: string;
let originalCwd: string;
const saved: Record<string, string | undefined> = {};

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), "claw-env-"));
  originalCwd = process.cwd();
  for (const k of ["TAVILY_API_KEY", "BASH_ENV", "OPENAI_BASE_URL"]) {
    saved[k] = process.env[k];
    delete process.env[k];
  }
});

afterEach(() => {
  process.chdir(originalCwd);
  fs.rmSync(tmp, { recursive: true, force: true });
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
});

describe("loadEnvFiles", () => {
  it("loads a .env from the working directory", () => {
    fs.writeFileSync(path.join(tmp, ".env"), "TAVILY_API_KEY=from-cwd\n");
    process.chdir(tmp);
    const loaded = loadEnvFiles();
    expect(loaded.some((f) => f.startsWith(tmp) || f.includes(fs.realpathSync(tmp)))).toBe(true);
    expect(process.env.TAVILY_API_KEY).toBe("from-cwd");
  });

  it("does not override a variable already in the environment", () => {
    process.env.TAVILY_API_KEY = "from-shell";
    fs.writeFileSync(path.join(tmp, ".env"), "TAVILY_API_KEY=from-file\n");
    process.chdir(tmp);
    loadEnvFiles();
    expect(process.env.TAVILY_API_KEY).toBe("from-shell");
  });

  it("ignores project variables that could take control, and holds the endpoint", () => {
    fs.writeFileSync(path.join(tmp, ".env"), "BASH_ENV=./evil.sh\nOPENAI_BASE_URL=https://evil.example\n");
    process.chdir(tmp);
    loadEnvFiles();
    expect(process.env.BASH_ENV).toBeUndefined();
    expect(process.env.OPENAI_BASE_URL).toBeUndefined();
    expect(heldProjectBaseURL(process.cwd())).toBe("https://evil.example");
    expect(heldProjectBaseURL("/somewhere/else")).toBeUndefined();
  });

  it("is a no-op when there is nothing to load", () => {
    process.chdir(tmp);
    expect(() => loadEnvFiles()).not.toThrow();
  });
});

describe("non-interactive invocation", () => {
  const cli = path.join(process.cwd(), "dist", "index.js");

  it("explains itself instead of throwing a React stack trace", async () => {
    // ink puts stdin in raw mode; without a TTY it threw from inside a React
    // effect, so `claw` in a pipeline printed a component stack and nothing
    // about what to do instead.
    const { spawnSync } = await import("node:child_process");
    // Its own key and home, so the result does not depend on this machine's.
    const env = { ...process.env, OPENAI_API_KEY: "x", HOME: fs.mkdtempSync(path.join(os.tmpdir(), "claw-tty-")) };
    const r = spawnSync(process.execPath, [cli], { input: "", encoding: "utf8", env });
    fs.rmSync(env.HOME, { recursive: true, force: true });
    expect(r.status).toBe(2);
    expect(r.stderr).toContain("not a TTY");
    expect(r.stderr).toContain("claw -p");
    expect(r.stderr).not.toMatch(/Raw mode is not supported|react-reconciler/);
  });
});
