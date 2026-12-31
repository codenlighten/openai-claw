import { describe, it, expect, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { readTool } from "../src/tools/read.js";
import { writeTool } from "../src/tools/write.js";
import { editTool } from "../src/tools/edit.js";
import { bashTool } from "../src/tools/bash.js";
import type { ToolContext } from "../src/tools/types.js";

let tmp: string;
const ctx = (): ToolContext => ({
  config: {
    workdir: tmp,
    homeDir: tmp,
    projectDir: tmp,
    memoryDir: tmp,
    model: "x",
    apiKey: "x",
    allowedTools: [],
    deniedTools: [],
    contextWindow: 0,
    compactThreshold: 1,
    permissionMode: "ask",
    maxTurns: 50,
    maxToolResultChars: 50_000,
    models: {},
  },
  permissionCheck: async () => ({ allow: true }),
});

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), "claw-tools-"));
});

afterEach(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
});

describe("Read", () => {
  it("returns line-numbered content", async () => {
    const p = path.join(tmp, "a.txt");
    fs.writeFileSync(p, "alpha\nbeta\ngamma\n");
    const r = await readTool.run({ file_path: p }, ctx());
    expect(r.content).toContain("\talpha");
    expect(r.content).toContain("\tbeta");
  });

  it("refuses to read image files", async () => {
    const p = path.join(tmp, "x.png");
    fs.writeFileSync(p, Buffer.from([0x89, 0x50]));
    const r = await readTool.run({ file_path: p }, ctx());
    expect(r.isError).toBe(true);
    expect(r.content).toMatch(/image file/i);
  });

  it("errors on nonexistent file", async () => {
    const r = await readTool.run({ file_path: path.join(tmp, "nope.txt") }, ctx());
    expect(r.isError).toBe(true);
  });
});

describe("Write", () => {
  it("creates a new file with a diff display", async () => {
    const p = path.join(tmp, "new.txt");
    const r = await writeTool.run({ file_path: p, content: "hello\n" }, ctx());
    expect(fs.readFileSync(p, "utf8")).toBe("hello\n");
    expect(r.display).toBeDefined();
    expect(r.display).toMatch(/\+hello/);
  });
});

describe("Edit", () => {
  it("performs an exact single-occurrence replacement", async () => {
    const p = path.join(tmp, "e.txt");
    fs.writeFileSync(p, "before\nmiddle\nafter\n");
    const r = await editTool.run(
      { file_path: p, old_string: "middle", new_string: "MIDDLE" },
      ctx()
    );
    expect(r.isError).toBeFalsy();
    expect(fs.readFileSync(p, "utf8")).toContain("MIDDLE");
  });

  it("fails when old_string is not unique", async () => {
    const p = path.join(tmp, "dup.txt");
    fs.writeFileSync(p, "a\na\n");
    const r = await editTool.run(
      { file_path: p, old_string: "a", new_string: "b" },
      ctx()
    );
    expect(r.isError).toBe(true);
    expect(r.content).toMatch(/not unique/);
  });

  it("replace_all bypasses uniqueness", async () => {
    const p = path.join(tmp, "all.txt");
    fs.writeFileSync(p, "a\na\n");
    const r = await editTool.run(
      { file_path: p, old_string: "a", new_string: "b", replace_all: true },
      ctx()
    );
    expect(r.isError).toBeFalsy();
    expect(fs.readFileSync(p, "utf8")).toBe("b\nb\n");
  });

  it("rejects when new_string == old_string", async () => {
    const p = path.join(tmp, "same.txt");
    fs.writeFileSync(p, "x");
    const r = await editTool.run(
      { file_path: p, old_string: "x", new_string: "x" },
      ctx()
    );
    expect(r.isError).toBe(true);
  });

  it("matches across mismatched line endings (CRLF file, LF query)", async () => {
    const p = path.join(tmp, "crlf.txt");
    fs.writeFileSync(p, "alpha\r\nbeta\r\ngamma\r\n");
    const r = await editTool.run(
      { file_path: p, old_string: "alpha\nbeta", new_string: "alpha\nBETA" },
      ctx()
    );
    expect(r.isError).toBeFalsy();
    // CRLF preserved on disk.
    expect(fs.readFileSync(p, "utf8")).toBe("alpha\r\nBETA\r\ngamma\r\n");
  });
});

describe("Bash", () => {
  it("returns an error instead of crashing when the shell cannot spawn", async () => {
    // An unspawnable child emits "error"; with no listener Node rethrows it as
    // an uncaught exception and takes the whole CLI down.
    const badCtx = { ...ctx(), config: { ...ctx().config, workdir: path.join(tmp, "gone") } };
    const res = await bashTool.run({ command: "echo hi" }, badCtx);
    expect(res.isError).toBe(true);
    expect(res.content).toContain("Failed to start command");
  });

  it("runs a command and reports the exit code", async () => {
    const res = await bashTool.run({ command: "echo hello" }, ctx());
    expect(res.isError).toBeFalsy();
    expect(res.content).toContain("hello");
    expect(res.content).toContain("[exit code: 0]");
  });

  it("flags a non-zero exit", async () => {
    const res = await bashTool.run({ command: "exit 3" }, ctx());
    expect(res.isError).toBe(true);
    expect(res.content).toContain("[exit code: 3]");
  });
});

describe("Bash background + BashOutput + KillShell", () => {
  it("starts a background shell, polls output, then kills it", async () => {
    const { bashTool } = await import("../src/tools/bash.js");
    const { bashOutputTool, killShellTool } = await import("../src/tools/shell.js");

    const c = ctx();
    const start = await bashTool.run(
      { command: "for i in 1 2 3; do echo line$i; sleep 0.05; done; sleep 5", run_in_background: true },
      c
    );
    expect(start.isError).toBeFalsy();
    const idMatch = String(start.content).match(/shell (sh_[a-z0-9_]+)/);
    expect(idMatch).toBeTruthy();
    const shellId = idMatch![1];

    // Give the shell time to emit a few lines.
    await new Promise((r) => setTimeout(r, 300));

    const poll1 = await bashOutputTool.run({ shell_id: shellId }, c);
    expect(poll1.isError).toBeFalsy();
    expect(String(poll1.content)).toMatch(/line1/);

    const kill = await killShellTool.run({ shell_id: shellId }, c);
    expect(kill.isError).toBeFalsy();
  });

  it("BashOutput errors on unknown shell_id", async () => {
    const { bashOutputTool } = await import("../src/tools/shell.js");
    const r = await bashOutputTool.run({ shell_id: "sh_doesntexist" }, ctx());
    expect(r.isError).toBe(true);
  });
});

describe("Read (.ipynb)", () => {
  it("returns cell sources and outputs", async () => {
    const p = path.join(tmp, "nb.ipynb");
    fs.writeFileSync(
      p,
      JSON.stringify({
        cells: [
          { cell_type: "markdown", source: ["# title\n"] },
          {
            cell_type: "code",
            source: ["print('hi')\n"],
            outputs: [{ text: ["hi\n"] }],
          },
        ],
      })
    );
    const r = await readTool.run({ file_path: p }, ctx());
    expect(r.content).toContain("[cell 1 type=markdown]");
    expect(r.content).toContain("# title");
    expect(r.content).toContain("[cell 2 type=code]");
    expect(r.content).toContain("print('hi')");
    expect(r.content).toContain("[cell 2 output]");
    expect(r.content).toContain("hi");
  });
});

describe("line endings", () => {
  it("Write keeps a CRLF file's line endings when overwriting", async () => {
    // Edit already did this; Write did not, so the same request produced
    // different files depending on which tool the model chose.
    const fp = path.join(tmp, "windows.js");
    fs.writeFileSync(fp, "line one\r\nlet greeting = 'helo';\r\nline three\r\n");
    const res = await writeTool.run(
      { file_path: fp, content: "line one\nlet greeting = 'hello';\nline three\n" },
      ctx()
    );
    expect(res.isError).toBeFalsy();
    const after = fs.readFileSync(fp, "utf8");
    expect(after).toContain("hello");
    expect(after.split("\n").filter(Boolean).every((l) => l.endsWith("\r"))).toBe(true);
    expect(res.content).toContain("kept CRLF");
  });

  it("Write leaves an LF file alone", async () => {
    const fp = path.join(tmp, "unix.js");
    fs.writeFileSync(fp, "a\nb\n");
    await writeTool.run({ file_path: fp, content: "c\nd\n" }, ctx());
    expect(fs.readFileSync(fp, "utf8")).toBe("c\nd\n");
  });

  it("Write honors content that deliberately carries CRLF", async () => {
    const fp = path.join(tmp, "new.txt");
    await writeTool.run({ file_path: fp, content: "x\r\ny\r\n" }, ctx());
    expect(fs.readFileSync(fp, "utf8")).toBe("x\r\ny\r\n");
  });

  it("Edit still preserves CRLF", async () => {
    const fp = path.join(tmp, "edit-crlf.js");
    fs.writeFileSync(fp, "a\r\nhelo\r\nc\r\n");
    await editTool.run({ file_path: fp, old_string: "helo", new_string: "hello" }, ctx());
    expect(fs.readFileSync(fp, "utf8")).toBe("a\r\nhello\r\nc\r\n");
  });
});

describe("Read ranges", () => {
  it("never makes a file with content look empty", async () => {
    const p = path.join(tmp, "range.txt");
    fs.writeFileSync(p, "first\nsecond\n");
    for (const range of [{ offset: 0 }, { offset: 0, limit: 20 }, { offset: -5 }, { limit: 0 }, { offset: 1 }]) {
      const r = await readTool.run({ file_path: p, ...range }, ctx());
      expect(r.content).toContain("     1\tfirst");
      expect(r.content).toContain("     2\tsecond");
    }
    const past = await readTool.run({ file_path: p, offset: 99 }, ctx());
    expect(past.isError).toBe(true);
    expect(past.content).toContain("past the end");
  });

  it("says so when a file really is empty", async () => {
    const p = path.join(tmp, "empty.txt");
    fs.writeFileSync(p, "");
    expect((await readTool.run({ file_path: p, offset: 0 }, ctx())).content).toBe("(file is empty)");
  });
});
