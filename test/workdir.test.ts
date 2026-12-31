import { describe, it, expect, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { readTool } from "../src/tools/read.js";
import { writeTool } from "../src/tools/write.js";
import { editTool } from "../src/tools/edit.js";
import { lsTool } from "../src/tools/ls.js";
import { globTool } from "../src/tools/glob.js";
import { grepTool } from "../src/tools/grep.js";
import type { ToolContext } from "../src/tools/types.js";

// A worktree subagent, `claw pr` and --workdir all run with a workdir that is
// not the process directory. Relative paths used to land in the latter.
let work: string;
let ctx: ToolContext;

beforeEach(() => {
  work = fs.mkdtempSync(path.join(os.tmpdir(), "claw-workdir-"));
  fs.mkdirSync(path.join(work, "sub"));
  fs.writeFileSync(path.join(work, "sub", "a.txt"), "needle\n");
  ctx = { config: { workdir: work, homeDir: work, memoryDir: work } } as ToolContext;
});
afterEach(() => fs.rmSync(work, { recursive: true, force: true }));

describe("relative paths resolve against the workdir", () => {
  it("Read, LS, Glob and Grep", async () => {
    expect((await readTool.run({ file_path: "sub/a.txt" }, ctx)).content).toContain("needle");
    expect((await lsTool.run({ path: "sub" }, ctx)).content).toBe("a.txt");
    expect((await globTool.run({ pattern: "*.txt", path: "sub" }, ctx)).content).toBe(path.join(work, "sub", "a.txt"));
    expect((await grepTool.run({ pattern: "needle", path: "./sub/a.txt" }, ctx)).isError).toBeFalsy();
  });

  it("Write and Edit, leaving the process directory alone", async () => {
    const name = `claw-workdir-probe-${process.pid}.txt`;
    await writeTool.run({ file_path: name, content: "one" }, ctx);
    await editTool.run({ file_path: name, old_string: "one", new_string: "two" }, ctx);
    expect(fs.readFileSync(path.join(work, name), "utf8")).toBe("two");
    expect(fs.existsSync(path.resolve(name))).toBe(false);
  });
});
