import { expect, it, vi } from "vitest";
import dns from "node:dns";
import http from "node:http";
import net, { type AddressInfo } from "node:net";
import { neverConnected } from "../src/connect.js";

it("waits longer than Node's 250 ms for each address", async () => {
  expect(net.getDefaultAutoSelectFamilyAttemptTimeout()).toBe(3000);
});

it("knows a failure to connect from a lost reply", async () => {
  const failure = (url: string) => fetch(url).then(() => undefined, (e) => e);
  const server = http.createServer((_req, res) => void res.destroy());
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const { port } = server.address() as AddressInfo;
  expect(neverConnected(await failure(`http://127.0.0.1:${port}/`))).toBe(false); // connected, then dropped
  await new Promise((r) => server.close(r));
  expect(neverConnected(await failure(`http://127.0.0.1:${port}/`))).toBe(true);

  // What a slow network looked like: no answer on IPv4, no route on IPv6.
  net.setDefaultAutoSelectFamilyAttemptTimeout(250);
  const lookup = vi.spyOn(dns, "lookup").mockImplementation(((_h: string, _o: object, cb: Function) =>
    cb(null, [{ address: "192.0.2.1", family: 4 }, { address: "::ffff:0:0", family: 6 }])) as any);
  try {
    const e = await failure("http://slow.invalid/");
    expect(neverConnected(e)).toBe(true);
  } finally {
    lookup.mockRestore();
    net.setDefaultAutoSelectFamilyAttemptTimeout(3000);
  }
  expect(neverConnected({ status: 500 })).toBe(false);
  expect(neverConnected({ cause: { code: "ETIMEDOUT" } })).toBe(false);
  expect(neverConnected({ cause: { cause: { code: "ETIMEDOUT", errors: [{ syscall: "connect" }, { syscall: "connect" }] } } })).toBe(true);
}, 15_000);
