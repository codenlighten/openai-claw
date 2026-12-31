import { describe, it, expect, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import http from "node:http";
import { createHash } from "node:crypto";
import type { AddressInfo } from "node:net";
import { createDashboardServer } from "../src/web/index.js";
import { saveSession } from "../src/session.js";
import { appendCostLog } from "../src/cost.js";
import type { ClawConfig } from "../src/config.js";
import type { ChatMessage } from "../src/client.js";

let tmp: string;
let server: http.Server | null;
let port: number;

const cfg = (): ClawConfig => ({
  workdir: tmp,
  homeDir: tmp,
  projectDir: tmp,
  memoryDir: tmp,
  model: "test",
  apiKey: "x",
  allowedTools: [],
  deniedTools: [],
  contextWindow: 0,
  compactThreshold: 1,
  permissionMode: "ask",
  maxTurns: 50,
  maxToolResultChars: 50_000,
  models: {},
});

function get(p: string): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    http
      .get(`http://localhost:${port}${p}`, (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString("utf8") }));
      })
      .on("error", reject);
  });
}

beforeEach(async () => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), "claw-dashboard-"));
  // Port 0 lets the OS hand us a free port. Picking one at random raced with
  // whatever else was listening and made this suite flaky.
  const s = createDashboardServer(cfg());
  await new Promise<void>((resolve) => s.listen(0, "127.0.0.1", () => resolve()));
  port = (s.address() as AddressInfo).port;
  server = s;
});

afterEach(async () => {
  if (server) await new Promise<void>((r) => server!.close(() => r()));
  server = null;
  fs.rmSync(tmp, { recursive: true, force: true });
});

describe("dashboard HTTP API", () => {
  it("serves /api/meta", async () => {
    const r = await get("/api/meta");
    expect(r.status).toBe(200);
    const data = JSON.parse(r.body);
    expect(data.workdir).toBe(tmp);
  });

  it("serves the index HTML", async () => {
    const r = await get("/");
    expect(r.status).toBe(200);
    expect(r.body).toContain("openai-claw");
  });

  it("lists sessions and serves a specific one", async () => {
    const { id } = saveSession(cfg(), [{ role: "user", content: "hello" }] as ChatMessage[]);
    const list = JSON.parse((await get("/api/sessions")).body);
    expect(list.find((s: any) => s.id === id)).toBeTruthy();
    const detail = JSON.parse((await get(`/api/sessions/${encodeURIComponent(id)}`)).body);
    expect(detail.messages?.[0]?.content).toBe("hello");
  });

  it("aggregates the cost log", async () => {
    appendCostLog(cfg(), { model: "gpt-5-nano", prompt_tokens: 100, cached_tokens: 50, completion_tokens: 20, costUSD: 0.001 });
    const data = JSON.parse((await get("/api/cost")).body);
    expect(data.entries).toHaveLength(1);
    expect(data.byModel[0].model).toBe("gpt-5-nano");
  });

  it("returns {} for evals when no report file exists", async () => {
    const data = JSON.parse((await get("/api/evals")).body);
    expect(data).toEqual({});
  });
});

function getAs(host: string): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string }> {
  return new Promise((resolve, reject) => {
    http
      .get({ host: "127.0.0.1", port, path: "/", headers: { host } }, (res) => {
        let body = "";
        res.on("data", (c) => (body += c));
        res.on("end", () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body }));
      })
      .on("error", reject);
  });
}

describe("dashboard exposure", () => {
  it("refuses a request that arrives under another name (DNS rebinding)", async () => {
    for (const host of ["evil.example", `evil.example:${port}`, "localhost.evil.example"]) {
      expect((await getAs(host)).status).toBe(403);
    }
    for (const host of [`localhost:${port}`, `127.0.0.1:${port}`, `[::1]:${port}`]) {
      expect((await getAs(host)).status).toBe(200);
    }
  });

  it("allows exactly its own script through the content security policy", async () => {
    const { headers, body } = await getAs("localhost");
    const script = /<script>([\s\S]*?)<\/script>/.exec(body)![1];
    const hash = createHash("sha256").update(script, "utf8").digest("base64");
    expect(headers["content-security-policy"]).toContain(`script-src 'sha256-${hash}'`);
  });

  it("renders session text as text, not markup", async () => {
    const { body } = await getAs("localhost");
    const script = /<script>([\s\S]*?)<\/script>/.exec(body)![1];
    const src = /const esc = (.*);\n/.exec(script)![1];
    const esc = new Function(`return ${src}`)() as (v: unknown) => string;
    expect(esc(`<img src=x onerror="a('b')">&`)).not.toMatch(/[<>"']/);
    expect(script).toContain("esc(s.preview)");
  });
});
