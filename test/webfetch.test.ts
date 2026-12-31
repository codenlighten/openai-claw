import { describe, it, expect, beforeAll, afterAll } from "vitest";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { webFetchTool } from "../src/tools/webfetch.js";
import { htmlToText } from "../src/tools/html.js";
import type { ToolContext } from "../src/tools/types.js";

const ctx = {} as ToolContext;
let site: http.Server;
let internal: http.Server;
let sitePort: number;
let internalHits = 0;

const listen = (s: http.Server) =>
  new Promise<number>((r) => s.listen(0, "127.0.0.1", () => r((s.address() as AddressInfo).port)));
const fetchPath = (p: string, c = ctx) =>
  webFetchTool.run({ url: `http://127.0.0.1:${sitePort}${p}`, prompt: "x" }, c);

beforeAll(async () => {
  internal = http.createServer((_q, r) => {
    internalHits++;
    r.end("INTERNAL");
  });
  const internalPort = await listen(internal);
  site = http.createServer((q, r) => {
    if (q.url === "/away") return void r.writeHead(302, { location: `http://127.0.0.1:${internalPort}/` }).end();
    if (q.url === "/file") return void r.writeHead(302, { location: "file:///etc/passwd" }).end();
    if (q.url === "/here") return void r.writeHead(301, { location: "/page" }).end();
    if (q.url === "/loop") return void r.writeHead(302, { location: "/loop" }).end();
    if (q.url === "/hang") return;
    if (q.url === "/big") return void r.end("<p>start</p>" + " ".repeat(6 * 1024 * 1024));
    r.end("<p>hello <b>page</b></p><script>no()</script>");
  });
  sitePort = await listen(site);
});

afterAll(() => {
  site.closeAllConnections();
  site.close();
  internal.close();
});

describe("WebFetch", () => {
  it("extracts text and follows a redirect on the same host", async () => {
    const r = await fetchPath("/here");
    expect(r.isError).toBeFalsy();
    expect(r.content).toContain("hello page");
    expect(r.content).not.toContain("no()");
  });

  it("reports a redirect to another host without contacting it", async () => {
    const r = await fetchPath("/away");
    expect(r.isError).toBe(true);
    expect(r.content).toContain("redirects to a different host");
    expect(internalHits).toBe(0);
  });

  it("refuses a redirect to another scheme", async () => {
    expect((await fetchPath("/file")).isError).toBe(true);
  });

  it("stops a redirect loop", async () => {
    expect((await fetchPath("/loop")).content).toContain("Too many redirects");
  });

  it("caps the body it reads", async () => {
    const r = await fetchPath("/big");
    expect(r.content).toContain("start");
    expect(r.content).toContain("page truncated");
  });

  it("stops when the run is aborted", async () => {
    const r = await fetchPath("/hang", { abortSignal: AbortSignal.timeout(50) } as ToolContext);
    expect(r.isError).toBe(true);
  });
});

describe("htmlToText", () => {
  it("gives up on markup that would freeze the session, without blocking it", async () => {
    let ticks = 0;
    const timer = setInterval(() => ticks++, 20);
    const hostile = "<table><tr><td>".repeat(150_000);
    await expect(htmlToText(hostile, { maxChars: 1000, timeoutMs: 700 })).rejects.toThrow(/too complex/);
    clearInterval(timer);
    expect(ticks).toBeGreaterThan(5);
  });
});
