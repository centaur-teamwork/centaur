import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer, connect, Socket, type AddressInfo, type Server } from "node:net";
import { afterEach, beforeEach, expect, test } from "vitest";
import { createEgressProxy, listeningLine, type EgressProxy, type EgressProxyConfig } from "../src/proxy.js";

let upstream: Server;
let upstreamPort: number;
let proxy: EgressProxy | undefined;
let proxyPort: number;
let lines: string[];
let connector: ((a: string, p: number) => Socket) | undefined;
let warnings: string[];
let dir: string;
let file: string;
const open: Socket[] = [];
const resolved: Record<string, string[]> = {};

beforeEach(async () => {
  lines = [];
  connector = undefined;
  warnings = [];
  dir = mkdtempSync(join(tmpdir(), "egress-"));
  file = join(dir, "hosts");
  writeFileSync(file, "# team\nexample.com\n*.wild.test\n");
  for (const k of Object.keys(resolved)) delete resolved[k];
  upstream = createServer((s) => {
    s.on("data", (d) => s.write(Buffer.concat([Buffer.from("echo:"), d])));
    s.on("error", () => {});
  });
  await new Promise<void>((r) => upstream.listen(0, "127.0.0.1", r));
  upstreamPort = (upstream.address() as AddressInfo).port;
});

afterEach(async () => {
  for (const s of open.splice(0)) s.destroy();
  await proxy?.close();
  proxy = undefined;
  upstream.close();
});

async function start(over: Partial<EgressProxyConfig> = {}, blocked?: (a: string) => boolean) {
  const myLines = lines;
  const myWarnings = warnings;
  proxy = createEgressProxy(
    { allowedHostsFile: file, maxConnections: 200, idleTimeoutMs: 60_000, headTimeoutMs: 10_000, reloadIntervalMs: 20, ...over },
    {
      lookup: async (h) => resolved[h] ?? ["127.0.0.1"],
      connect: (a, p) => (connector ? connector(a, p) : connect({ host: "127.0.0.1", port: upstreamPort })),
      // relaxed for the fake upstream on loopback; the real check is tested in addresses.test.ts
      isBlockedAddress: blocked ?? ((a) => a !== "127.0.0.1" && /^(10\.|100\.64\.|::ffff:)/.test(a)),
      logLine: (l) => myLines.push(l),
      warn: (w) => myWarnings.push(w),
    },
  );
  await new Promise<void>((r) => proxy!.server.listen(0, "127.0.0.1", r));
  proxyPort = (proxy.server.address() as AddressInfo).port;
}

function dial(): Socket {
  const s = connect({ host: "127.0.0.1", port: proxyPort });
  s.on("error", () => {});
  open.push(s);
  return s;
}

function readUntil(s: Socket, pred: (all: string) => boolean): Promise<string> {
  return new Promise((resolve) => {
    let all = "";
    const check = () => pred(all) && resolve(all);
    s.on("data", (d) => ((all += d.toString()), check()));
    s.on("close", () => resolve(all));
  });
}

async function connectReq(target: string): Promise<{ status: number; sock: Socket }> {
  const s = dial();
  s.write(`CONNECT ${target} HTTP/1.1\r\nHost: ${target}\r\n\r\n`);
  const head = await readUntil(s, (a) => a.includes("\r\n\r\n"));
  s.removeAllListeners("data");
  return { status: Number(head.split(" ")[1]), sock: s };
}

const waitFor = async (f: () => boolean) => {
  for (let i = 0; i < 200 && !f(); i++) await new Promise((r) => setTimeout(r, 10));
  expect(f()).toBe(true);
};
const logs = () => lines.map((l) => JSON.parse(l) as Record<string, unknown>);

test("tunnel carries bytes both ways and logs one line", async () => {
  await start();
  const { status, sock } = await connectReq("example.com:443");
  expect(status).toBe(200);
  sock.write("hello");
  expect(await readUntil(sock, (a) => a.includes("echo:hello"))).toContain("echo:hello");
  sock.destroy();
  await waitFor(() => lines.length === 1);
  const l = logs()[0]!;
  expect(l).toMatchObject({ host: "example.com", result: "allowed", bytesToUpstream: 5, bytesFromUpstream: 10 });
  expect(typeof l["time"]).toBe("string");
  expect(l["client"]).toBeTruthy();
  expect(typeof l["durationMs"]).toBe("number");
});

test("built-in hosts, wildcard, case and trailing dot are allowed", async () => {
  await start();
  for (const t of ["github.com:443", "API.GitHub.com.:443", "raw.githubusercontent.com:443", "a.b.wild.test:443", "wild.test:443"]) {
    expect((await connectReq(t)).status).toBe(200);
  }
});

test.each([
  ["evil.com:443", 403, "host_not_allowed"],
  ["sub.example.com:443", 403, "host_not_allowed"],
  ["example.com:80", 403, "port_not_allowed"],
  ["example.com:8443", 403, "port_not_allowed"],
  ["1.2.3.4:443", 400, "invalid_host"],
  ["127.0.0.1:443", 400, "invalid_host"],
  ["[::1]:443", 400, "invalid_host"],
  ["bad_host!:443", 400, "invalid_host"],
  ["example.com", 400, "invalid_host"],
])("CONNECT %s is refused with %i (%s)", async (target, code, reason) => {
  await start();
  expect((await connectReq(target)).status).toBe(code);
  await waitFor(() => lines.length === 1);
  expect(logs()[0]).toMatchObject({ result: reason });
  if (reason === "port_not_allowed") expect(logs()[0]).toMatchObject({ host: "example.com", port: Number(target.split(":")[1]) });
});

test.each([["10.0.0.5"], ["100.64.1.1"], ["::ffff:192.168.1.1"]])("allowed name resolving to %s is refused", async (addr) => {
  // use the real private-address check here
  const { isPrivateAddress } = await import("../src/addresses.js");
  await start({}, isPrivateAddress);
  resolved["example.com"] = ["140.82.112.3", addr];
  expect((await connectReq("example.com:443")).status).toBe(403);
  await waitFor(() => lines.length === 1);
  expect(logs()[0]).toMatchObject({ result: "private_address" });
});

test("plain HTTP is refused, /healthz answered", async () => {
  await start();
  const get = async (raw: string) => {
    const s = dial();
    s.write(raw);
    return readUntil(s, () => false);
  };
  expect(await get("GET http://example.com/ HTTP/1.1\r\nHost: example.com\r\n\r\n")).toMatch(/^HTTP\/1.1 403/);
  expect(await get("GET /other HTTP/1.1\r\nHost: x\r\n\r\n")).toMatch(/^HTTP\/1.1 403/);
  expect(await get("POST /healthz HTTP/1.1\r\nHost: x\r\ncontent-length: 0\r\n\r\n")).toMatch(/^HTTP\/1.1 403/);
  const ok = await get("GET /healthz HTTP/1.1\r\nHost: x\r\n\r\n");
  expect(ok).toMatch(/^HTTP\/1.1 200/);
  expect(ok.endsWith("ok")).toBe(true);
  expect(lines).toEqual([]);
});

test("allowlist changes take effect without a restart; unreadable file keeps the last list", async () => {
  await start();
  expect((await connectReq("new.test:443")).status).toBe(403);
  writeFileSync(file, "new.test\nbad line\n");
  await waitFor(() => warnings.some((w) => w.includes("line 2")));
  expect((await connectReq("new.test:443")).status).toBe(200);
  expect((await connectReq("example.com:443")).status).toBe(403);
  writeFileSync(file, "new.test\n");
  const { rmSync } = await import("node:fs");
  rmSync(file);
  await waitFor(() => warnings.some((w) => w.includes("cannot read")));
  expect((await connectReq("new.test:443")).status).toBe(200);
});

test("connection limit gives 503", async () => {
  await start({ maxConnections: 1 });
  const first = await connectReq("example.com:443");
  expect(first.status).toBe(200);
  expect((await connectReq("example.com:443")).status).toBe(503);
  await waitFor(() => logs().some((l) => l["result"] === "too_many_connections"));
  first.sock.destroy();
  await waitFor(() => logs().some((l) => l["result"] === "allowed"));
  expect((await connectReq("example.com:443")).status).toBe(200);
});

test("idle tunnel is closed", async () => {
  await start({ idleTimeoutMs: 100 });
  const { sock } = await connectReq("example.com:443");
  await new Promise<void>((r) => sock.on("close", () => r()));
  await waitFor(() => lines.length === 1);
  expect(logs()[0]).toMatchObject({ result: "allowed" });
});

test("a connection with no complete request head is closed", async () => {
  await start({ headTimeoutMs: 100 });
  const s = dial();
  s.write("CONNECT example.com:443 HTTP/1.1\r\n");
  await new Promise<void>((r) => s.on("close", () => r()));
  expect(lines).toEqual([]);
});

test("unresolvable host gives 502 and a log line", async () => {
  await start();
  resolved["example.com"] = [];
  expect((await connectReq("example.com:443")).status).toBe(502);
  await waitFor(() => lines.length === 1);
  expect(logs()[0]).toMatchObject({ result: "resolve_failed" });
});

test("an upstream connect that hangs is abandoned after the timeout", async () => {
  const made: Socket[] = [];
  connector = () => (made[made.length] = new Socket());
  await start({ connectTimeoutMs: 100 });
  expect((await connectReq("example.com:443")).status).toBe(502);
  expect(made).toHaveLength(1);
  expect(made[0]!.destroyed).toBe(true);
  await waitFor(() => lines.length === 1);
  expect(logs()[0]).toMatchObject({ result: "connect_failed" });
});

test("a pending upstream connect is destroyed when the client goes away, and the slot is freed", async () => {
  const made: Socket[] = [];
  connector = () => (made[made.length] = new Socket());
  await start({ connectTimeoutMs: 60_000, maxConnections: 1 });
  const s = dial();
  s.write("CONNECT example.com:443 HTTP/1.1\r\nHost: example.com:443\r\n\r\n");
  await waitFor(() => made.length === 1);
  s.destroy();
  await waitFor(() => made[0]!.destroyed);
  await waitFor(() => lines.length === 1);
  expect(logs()[0]).toMatchObject({ result: "connect_failed" });
  connector = undefined;
  expect((await connectReq("example.com:443")).status).toBe(200);
});

test("the listening line is JSON", () => {
  expect(JSON.parse(listeningLine(3128, 0))).toEqual({ time: "1970-01-01T00:00:00.000Z", event: "listening", port: 3128 });
});
