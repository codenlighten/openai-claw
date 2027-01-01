import { expect, it } from "vitest";
import { execSync, spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";

const cli = path.resolve("dist/index.js");

it("keeps the answers before and after the changed-tests question apart", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "claw-oneshot-"));
  const work = path.join(dir, "work");
  fs.mkdirSync(path.join(work, "test"), { recursive: true });
  fs.writeFileSync(path.join(work, "test/a.test.js"), 'it("x", () => expect(1).toBe(1));\n');
  execSync("git init -q && git add . && git -c user.name=t -c user.email=t@t commit -qm x", { cwd: work });
  const bash = (command: string) => ({ tool_calls: [{ index: 0, id: "c", type: "function", function: { name: "Bash", arguments: JSON.stringify({ command }) } }] });
  const replies = [bash("sed -i.bak 's/toBe(1)/toBe(2)/' test/a.test.js"), { content: "First answer." }, bash("mv test/a.test.js.bak test/a.test.js"), { content: "Second answer." }];
  const bodies: string[] = [];
  const server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (d) => (body += d));
    req.on("end", () => {
      const delta = replies[bodies.push(body) - 1];
      res.writeHead(200, { "content-type": "text/event-stream" });
      for (const choice of [{ delta, finish_reason: null }, { delta: {}, finish_reason: "tool_calls" in delta ? "tool_calls" : "stop" }]) {
        res.write(`data: ${JSON.stringify({ choices: [{ index: 0, ...choice }] })}\n\n`);
      }
      res.end("data: [DONE]\n\n");
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  try {
    const env = { PATH: process.env.PATH, HOME: dir, OPENAI_API_KEY: "x", OPENAI_BASE_URL: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1` };
    const child = spawn(process.execPath, [cli, "--dangerously-skip-permissions", "-p", "go"], { cwd: work, env, stdio: ["ignore", "pipe", "pipe"] });
    let out = "", errors = "";
    child.stdout.on("data", (d) => (out += d));
    child.stderr.on("data", (d) => (errors += d));
    const code = await new Promise((r) => child.on("close", r));
    expect({ code, out }).toEqual({ code: 0, out: "First answer.\n\nSecond answer.\n" });
    expect(bodies[2]).toContain("original lines that are gone");
    expect(errors).toContain("Asking the model to check them");
    expect(errors).not.toContain("Tests that were there before this run were changed");
  } finally {
    server.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
}, 30_000);

it("exits with 1 when the answer was cut off", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "claw-oneshot-"));
  let reason = "length";
  const server = http.createServer((req, res) => {
    req.resume().on("end", () => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      for (const choice of [{ delta: { content: "Half an ans" }, finish_reason: null }, { delta: {}, finish_reason: reason }]) {
        res.write(`data: ${JSON.stringify({ choices: [{ index: 0, ...choice }] })}\n\n`);
      }
      res.end("data: [DONE]\n\n");
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  try {
    const env = { PATH: process.env.PATH, HOME: dir, OPENAI_API_KEY: "x", OPENAI_BASE_URL: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1` };
    const run = async () => {
      const child = spawn(process.execPath, [cli, "-p", "go"], { cwd: dir, env, stdio: ["ignore", "pipe", "pipe"] });
      let out = "", errors = "";
      child.stdout.on("data", (d) => (out += d));
      child.stderr.on("data", (d) => (errors += d));
      const code = await new Promise((r) => child.on("close", r));
      return { code, out, warned: errors.includes("was cut off") };
    };
    expect(await run()).toEqual({ code: 1, out: "Half an ans\n", warned: true });
    reason = "stop";
    expect(await run()).toEqual({ code: 0, out: "Half an ans\n", warned: false });
  } finally {
    server.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
}, 30_000);
