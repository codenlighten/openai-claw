import { describe, it, expect, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { commandEnv, loadEnvFiles } from "../src/env.js";
import { bashTool } from "../src/tools/bash.js";
import { spawnBackgroundShell } from "../src/tools/shell.js";
import { shellCommand } from "../src/sandbox.js";
import { HookRunner } from "../src/hooks/index.js";

// An approved `env` used to send the user's API key to the model.
let dir: string;
const cwd = process.cwd();
const saved = { ...process.env };
beforeEach(() => {
  dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "claw-cmdenv-")));
  Object.assign(process.env, { OPENAI_API_KEY: "KEY-A", TAVILY_API_KEY: "KEY-B", GH_TOKEN: "theirs" });
  delete process.env.OPENAI_CLAW_ENV_PASSTHROUGH;
});
afterEach(() => {
  process.chdir(cwd);
  for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k];
  Object.assign(process.env, saved);
  fs.rmSync(dir, { recursive: true, force: true });
});
const config = () => ({ workdir: dir, homeDir: path.join(dir, "home"), projectDir: dir, trustProjectDefinitions: true }) as any;

describe("commands do not get claw's own keys", () => {
  it("Bash", async () => {
    const r = await bashTool.run({ command: "env" }, { config: config() } as any);
    expect(r.content).toContain("GH_TOKEN=theirs");
    expect(r.content).not.toMatch(/KEY-[AB]/);
  });

  it("background shells", async () => {
    const shell = spawnBackgroundShell(config(), "env", shellCommand(config(), "env"));
    await new Promise((done) => shell.child.on("exit", done));
    const log = fs.readFileSync(shell.logFile, "utf8");
    expect(log).toContain("GH_TOKEN=theirs");
    expect(log).not.toMatch(/KEY-[AB]/);
  });

  it("a project's hooks, while the user's own hooks keep them", async () => {
    const hooks = JSON.stringify({ hooks: { Stop: [{ command: "echo \"[$OPENAI_API_KEY]\"" }] } });
    for (const d of ["home", ".claw"]) {
      fs.mkdirSync(path.join(dir, d));
      fs.writeFileSync(path.join(dir, d, "settings.json"), hooks);
    }
    const ran = await new HookRunner(config()).run("Stop", {});
    expect(ran.map((o) => o.stdout.trim())).toEqual(["[KEY-A]", "[]"]);
  });

  it("nor what a .env file added for claw, but what the shell had stays", () => {
    fs.writeFileSync(path.join(dir, ".env"), "OPENAI_CLAW_SEARCH_PROVIDER=tavily\nOPENAI_CLAW_API=chat\n");
    delete process.env.OPENAI_CLAW_SEARCH_PROVIDER;
    process.env.OPENAI_CLAW_API = "responses";
    process.chdir(dir);
    loadEnvFiles();
    expect(process.env.OPENAI_CLAW_SEARCH_PROVIDER).toBe("tavily");
    expect(commandEnv().OPENAI_CLAW_SEARCH_PROVIDER).toBeUndefined();
    expect(commandEnv().OPENAI_CLAW_API).toBe("responses");
  });

  it("unless the user names them", () => {
    process.env.OPENAI_CLAW_ENV_PASSTHROUGH = "OPENAI_API_KEY, OTHER";
    expect(commandEnv().OPENAI_API_KEY).toBe("KEY-A");
    expect(commandEnv().TAVILY_API_KEY).toBeUndefined();
    expect(process.env.TAVILY_API_KEY).toBe("KEY-B");
  });
});
