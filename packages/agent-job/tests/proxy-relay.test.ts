import http from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, test } from "vitest";
import { startRelay, type Relay } from "../src/proxy-relay.js";

const closers: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const c of closers.splice(0)) await c();
});

async function stub(handler: http.RequestListener): Promise<string> {
  const s = http.createServer(handler);
  await new Promise<void>((r) => s.listen(0, "127.0.0.1", () => r()));
  closers.push(() => new Promise((r) => { s.closeAllConnections(); s.close(() => r()); }));
  return `http://127.0.0.1:${(s.address() as AddressInfo).port}`;
}
async function relayTo(target: string): Promise<Relay> {
  const r = await startRelay({ target });
  closers.push(() => r.close());
  return r;
}
const refuse = (status: number, body: string, type = "application/json"): http.RequestListener => (_q, res) => {
  res.writeHead(status, { "content-type": type });
  res.end(body);
};

describe("startRelay", () => {
  test("records the proxy's status and JSON error", async () => {
    const r = await relayTo(await stub(refuse(429, JSON.stringify({ type: "error", error: { type: "rate_limit_error", message: "[ai-proxy] limit", secret: "no" } }))));
    const res = await fetch(`${r.url}/v1/messages`, { method: "POST", body: "{}" });
    expect(res.status).toBe(429);
    expect(await res.json()).toMatchObject({ error: { message: "[ai-proxy] limit" } });
    expect(r.lastOutcome()).toEqual({ kind: "refused", status: 429, type: "rate_limit_error", message: "[ai-proxy] limit" });
  });
  test("a non-JSON failure records only the status", async () => {
    const r = await relayTo(await stub(refuse(500, "<html>secret</html>", "text/html")));
    await (await fetch(`${r.url}/x`)).text();
    expect(r.lastOutcome()).toEqual({ kind: "refused", status: 500 });
  });
  test("a later success clears an earlier failure; the request is forwarded unchanged", async () => {
    let n = 0;
    let seen = "";
    const r = await relayTo(
      await stub((q, res) => {
        seen = `${q.method} ${q.url} ${q.headers["x-api-key"]}`;
        if (n++ === 0) return refuse(429, "{}")(q, res);
        res.end("fine");
      }),
    );
    await (await fetch(`${r.url}/v1/messages?a=1`, { method: "POST", headers: { "x-api-key": "k" }, body: "b" })).text();
    expect(r.lastOutcome()?.kind).toBe("refused");
    await (await fetch(`${r.url}/v1/messages?a=1`, { method: "POST", headers: { "x-api-key": "k" }, body: "b" })).text();
    expect(r.lastOutcome()).toEqual({ kind: "ok" });
    expect(seen).toBe("POST /v1/messages?a=1 k");
  });
  test("streams chunks in order", async () => {
    const r = await relayTo(
      await stub(async (_q, res) => {
        res.writeHead(200, { "content-type": "text/event-stream" });
        for (const c of ["one\n", "two\n", "three\n"]) {
          res.write(c);
          await new Promise((x) => setTimeout(x, 20));
        }
        res.end();
      }),
    );
    const res = await fetch(r.url);
    expect(res.headers.get("content-type")).toBe("text/event-stream");
    expect(await res.text()).toBe("one\ntwo\nthree\n");
  });
  test("an unreachable target gives a 502 and `unreachable`", async () => {
    const dead = await stub(() => {});
    await closers.pop()!();
    const r = await relayTo(dead);
    const res = await fetch(r.url);
    expect(res.status).toBe(502);
    expect(r.lastOutcome()).toEqual({ kind: "unreachable", code: "ECONNREFUSED" });
  });
});
