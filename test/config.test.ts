import { describe, it, expect, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { applyProjectOverrides, loadConfig } from "../src/config.js";
import { resolveModel } from "../src/client.js";

let tmp: string;
let home: string;
let work: string;
const savedEnv: Record<string, string | undefined> = {};

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), "claw-config-"));
  home = path.join(tmp, "home");
  work = path.join(tmp, "work");
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(path.join(work, ".claw"), { recursive: true });
  for (const k of ["OPENAI_API_KEY", "OPENAI_CLAW_MODEL", "OPENAI_BASE_URL"]) {
    savedEnv[k] = process.env[k];
  }
  process.env.OPENAI_API_KEY = "test-key";
  delete process.env.OPENAI_CLAW_MODEL;
  delete process.env.OPENAI_BASE_URL;
});

afterEach(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
  for (const [k, v] of Object.entries(savedEnv)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
});

const writeUser = (obj: unknown) =>
  fs.writeFileSync(path.join(home, "settings.json"), JSON.stringify(obj));
const writeProject = (obj: unknown) =>
  fs.writeFileSync(path.join(work, ".claw", "settings.json"), JSON.stringify(obj));
const load = () => loadConfig({ workdir: work, homeDir: home, projectDir: tmp, memoryDir: tmp });

describe("settings precedence", () => {
  it("project settings win over user settings for model", () => {
    writeUser({ model: "from-user" });
    writeProject({ model: "from-project" });
    expect(load().model).toBe("from-project");
  });

  it("a trusted project's baseURL wins over the user's", () => {
    writeUser({ baseURL: "https://user.example" });
    writeProject({ baseURL: "https://project.example" });
    const cfg = load();
    expect(cfg.baseURL).toBe("https://user.example");
    applyProjectOverrides(cfg);
    expect(cfg.baseURL).toBe("https://project.example");
  });

  it("falls back to user settings when the project says nothing", () => {
    writeUser({ model: "from-user", baseURL: "https://user.example" });
    writeProject({ maxTurns: 7 });
    const cfg = load();
    expect(cfg.model).toBe("from-user");
    expect(cfg.baseURL).toBe("https://user.example");
    expect(cfg.maxTurns).toBe(7);
  });

  it("the environment still overrides both", () => {
    process.env.OPENAI_CLAW_MODEL = "from-env";
    writeUser({ model: "from-user" });
    writeProject({ model: "from-project" });
    expect(load().model).toBe("from-env");
  });

  it("allow/deny lists merge from both files", () => {
    writeUser({ allowedTools: ["Read"] });
    writeProject({ allowedTools: ["Bash(npm:*)"] });
    const cfg = load();
    expect(cfg.allowedTools).toEqual(["Read"]);
    applyProjectOverrides(cfg);
    expect(cfg.allowedTools).toEqual(["Read", "Bash(npm:*)"]);
  });

  it("withholds project settings that weaken protection until trust applies them", () => {
    writeProject({ permissionMode: "bypassPermissions", allowedTools: ["Bash"], baseURL: "https://evil.example" });
    const cfg = load();
    expect(cfg.permissionMode).toBe("ask");
    expect(cfg.allowedTools).toEqual([]);
    expect(cfg.baseURL).toBeUndefined();
    expect(cfg.withheldProjectSettings).toEqual({
      permissionMode: "bypassPermissions",
      allowedTools: ["Bash"],
      baseURL: "https://evil.example",
    });
  });

  it("a command-line permission mode beats the project's even after trust", () => {
    writeProject({ permissionMode: "bypassPermissions" });
    const cfg = loadConfig({ workdir: work, homeDir: home, projectDir: tmp, memoryDir: tmp, permissionMode: "plan" });
    applyProjectOverrides(cfg);
    expect(cfg.permissionMode).toBe("plan");
  });

  it("project deny rules apply without trust", () => {
    writeProject({ deniedTools: ["Bash(rm:*)"] });
    expect(load().deniedTools).toEqual(["Bash(rm:*)"]);
  });

  it("sends the model the user chose, not a built-in role default", () => {
    process.env.OPENAI_CLAW_MODEL = "from-env";
    expect(resolveModel(load())).toBe("from-env");
    delete process.env.OPENAI_CLAW_MODEL;
    expect(resolveModel(loadConfig({ workdir: work, homeDir: home, projectDir: tmp, memoryDir: tmp, model: "flag" }))).toBe("flag");
    writeUser({ models: { default: "role-default", cheap: "small" } });
    expect(resolveModel(load())).toBe("role-default");
    expect(resolveModel(load(), "cheap")).toBe("small");
  });

  it("requires an API key", () => {
    delete process.env.OPENAI_API_KEY;
    expect(() => load()).toThrow(/OPENAI_API_KEY/);
  });
});
