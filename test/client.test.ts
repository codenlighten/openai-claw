import { describe, it, expect } from "vitest";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { OpenAIClient } from "../src/client.js";
import { lsTool } from "../src/tools/ls.js";
import type { ClawConfig } from "../src/config.js";

async function requestBody(model: string, withTools: boolean): Promise<any> {
  let body: any;
  const server = http.createServer((q, r) => {
    let raw = "";
    q.on("data", (c) => (raw += c));
    q.on("end", () => {
      body = JSON.parse(raw);
      r.setHeader("content-type", "application/json");
      r.end(JSON.stringify({ choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }] }));
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  const baseURL = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;
  await new OpenAIClient({ model, apiKey: "x", baseURL, api: "chat" } as ClawConfig).complete(
    [{ role: "user", content: "hi" }],
    withTools ? [lsTool] : []
  );
  server.closeAllConnections();
  server.close();
  return body;
}

describe("reasoning_effort", () => {
  it("is off for GPT-6 when tools are sent, which Chat Completions requires", async () => {
    expect((await requestBody("gpt-6-luna", true)).reasoning_effort).toBe("none");
  });

  it("is not sent without tools or to other models", async () => {
    expect(await requestBody("gpt-6-luna", false)).not.toHaveProperty("reasoning_effort");
    expect(await requestBody("gpt-4.1-mini", true)).not.toHaveProperty("reasoning_effort");
    expect(await requestBody("llama-3", true)).not.toHaveProperty("reasoning_effort");
  });
});
