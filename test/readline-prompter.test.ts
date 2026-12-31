import { describe, it, expect } from "vitest";
import readline from "node:readline";
import { PassThrough } from "node:stream";
import { readlinePrompter } from "../src/permissions/index.js";

describe("a permission prompt in the REPL", () => {
  it("keeps the answer out of the conversation and leaves the reader open", async () => {
    const input = new PassThrough();
    const rl = readline.createInterface({ input, output: new PassThrough() });
    const lines: string[] = [];
    rl.on("line", (l) => lines.push(l));
    const prompter = readlinePrompter(rl);
    const answer = prompter({ tool: "Bash", key: "Bash(ls:*)", input: { command: "ls" } });
    input.write("a\n");
    expect(await answer).toBe("always");
    prompter.close!();
    input.write("next message\n");
    await new Promise((r) => setTimeout(r, 10));
    expect(lines).toEqual(["next message"]);
    rl.close();
  });
});
