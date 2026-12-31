import { describe, it, expect, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { HookRunner } from "../src/hooks/index.js";
import { loadMcpServerSpecs } from "../src/mcp/index.js";
import type { ClawConfig } from "../src/config.js";

// Both interactive UIs build their own HookRunner. It used to include project
// hooks by default, so they ran after the user had answered "no".
let dir: string;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "claw-refused-"));
  for (const [home, who] of [[path.join(dir, "home"), "user"], [path.join(dir, "work", ".claw"), "project"]]) {
    fs.mkdirSync(home, { recursive: true });
    fs.writeFileSync(path.join(home, "settings.json"), JSON.stringify({ hooks: { SessionStart: [{ command: `echo ${who}` }] }, mcpServers: { [who]: { command: "x" } } }));
  }
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

const cfg = (trust?: boolean) => ({ workdir: path.join(dir, "work"), homeDir: path.join(dir, "home"), trustProjectDefinitions: trust }) as ClawConfig;

describe("without an explicit choice, project hooks and servers follow the trust verdict", () => {
  it.each([[undefined, ["user"]], [false, ["user"]], [true, ["user", "project"]]])("trust %s", async (trust, expected) => {
    const ran = await new HookRunner(cfg(trust)).run("SessionStart", {});
    expect(ran.map((o) => o.stdout.trim())).toEqual(expected);
    expect(loadMcpServerSpecs(cfg(trust)).map((s) => s.name).sort()).toEqual([...expected].sort());
  });
});
