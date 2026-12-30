// The egress proxy: HTTPS tunnels (CONNECT host:443) to allowed hosts, nothing else.
import { readFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { lookup as dnsLookup } from "node:dns/promises";
import { connect as netConnect, type Socket } from "node:net";
import { isPrivateAddress } from "./addresses.js";
import {
  BUILT_IN_HOSTS,
  buildAllowlist,
  isHostAllowed,
  isValidHostname,
  normalizeHost,
  parseAllowlistFile,
  type Allowlist,
} from "./hosts.js";

export interface EgressProxyConfig {
  /** File with the team's hosts, one per line. Optional: without it only the built-in hosts are allowed. */
  allowedHostsFile?: string | undefined;
  maxConnections: number;
  idleTimeoutMs: number;
  /** How long a connection may take to send a complete request head. */
  headTimeoutMs: number;
  /** How often the allowlist file is checked for changes. */
  reloadIntervalMs: number;
  /** How long one upstream connect may take, per address. Default 10 seconds. */
  connectTimeoutMs?: number | undefined;
}

export interface EgressProxyDeps {
  /** Resolve a name to all its addresses. */
  lookup(host: string): Promise<string[]>;
  /** Open a connection to an address that has been checked. */
  connect(address: string, port: number): Socket;
  /** Milliseconds since the epoch. */
  now(): number;
  /** True if the address must not be reached. */
  isBlockedAddress(address: string): boolean;
  /** One JSON line per tunnel. */
  logLine(line: string): void;
  warn(message: string): void;
}

export const defaultDeps: EgressProxyDeps = {
  lookup: async (host) => (await dnsLookup(host, { all: true })).map((r) => r.address),
  connect: (address, port) => netConnect({ host: address, port }),
  now: () => Date.now(),
  isBlockedAddress: isPrivateAddress,
  logLine: (line) => console.log(line),
  warn: (message) => console.warn(message),
};

export interface EgressProxy {
  server: Server;
  /** Re-read the allowlist file now. Also runs on a timer. */
  reload(): void;
  /** Stop the reload timer, the listener and every open tunnel. */
  close(): Promise<void>;
}

type Reason =
  | "allowed"
  | "invalid_host"
  | "port_not_allowed"
  | "host_not_allowed"
  | "private_address"
  | "too_many_connections"
  | "resolve_failed"
  | "connect_failed";

const STATUS: Record<Exclude<Reason, "allowed">, [number, string]> = {
  invalid_host: [400, "Bad Request"],
  port_not_allowed: [403, "Forbidden"],
  host_not_allowed: [403, "Forbidden"],
  private_address: [403, "Forbidden"],
  too_many_connections: [503, "Service Unavailable"],
  resolve_failed: [502, "Bad Gateway"],
  connect_failed: [502, "Bad Gateway"],
};

function parseTarget(target: string): { host: string; port: number } | undefined {
  const m = /^([^:]+):([0-9]{1,5})$/.exec(target);
  if (!m) return undefined;
  return { host: m[1] ?? "", port: Number(m[2]) };
}

export function createEgressProxy(config: EgressProxyConfig, partial: Partial<EgressProxyDeps> = {}): EgressProxy {
  const deps: EgressProxyDeps = { ...defaultDeps, ...partial };
  const builtIn = BUILT_IN_HOSTS;

  let allowlist: Allowlist = buildAllowlist(builtIn);
  let lastText: string | undefined;
  let lastFailure: string | undefined;

  function reload(): void {
    const file = config.allowedHostsFile;
    if (!file) return;
    let text: string;
    try {
      text = readFileSync(file, "utf8");
    } catch (err) {
      const msg = `cannot read allowlist ${file}: ${(err as Error).message}; keeping the last good list`;
      if (msg !== lastFailure) deps.warn(msg);
      lastFailure = msg;
      return;
    }
    lastFailure = undefined;
    if (text === lastText) return;
    lastText = text;
    const parsed = parseAllowlistFile(text);
    for (const w of parsed.warnings) deps.warn(w);
    allowlist = buildAllowlist([...builtIn, ...parsed.entries]);
  }
  reload();
  const timer = setInterval(reload, config.reloadIntervalMs);
  timer.unref();

  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    // Only an origin-form GET /healthz is answered; every other plain request is refused.
    if (req.method === "GET" && req.url === "/healthz") {
      res.writeHead(200, { "content-type": "text/plain", "content-length": 2, connection: "close" });
      res.end("ok");
      return;
    }
    res.writeHead(403, { "content-type": "text/plain", connection: "close" });
    res.end("Only HTTPS tunnels to allowed hosts are supported\n");
  });
  server.headersTimeout = 0;
  server.requestTimeout = 0;

  const sockets = new Set<Socket>();
  let active = 0;

  // A connection must send a complete request head soon after it opens.
  server.on("connection", (socket: Socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    const headTimer = setTimeout(() => socket.destroy(), config.headTimeoutMs);
    headTimer.unref();
    const done = () => clearTimeout(headTimer);
    socket.once("close", done);
    (socket as Socket & { _headDone?: () => void })._headDone = done;
  });
  server.on("request", (req) => (req.socket as Socket & { _headDone?: () => void })._headDone?.());
  server.on("clientError", (_err, socket) => {
    if (socket.writable) socket.end("HTTP/1.1 400 Bad Request\r\nconnection: close\r\n\r\n");
    else socket.destroy();
  });

  server.on("connect", (req: IncomingMessage, client: Socket, head: Buffer) => {
    (client as Socket & { _headDone?: () => void })._headDone?.();
    const startedAt = deps.now();
    const target = req.url ?? "";
    const clientAddress = client.remoteAddress ?? "";
    let host = target;
    let port: number | null = null;
    let bytesToUpstream = head.length;
    let bytesFromUpstream = 0;
    let logged = false;
    let upstream: Socket | undefined;
    let pending: Socket | undefined;
    let slot = false;

    const log = (result: Reason): void => {
      if (logged) return;
      logged = true;
      deps.logLine(
        JSON.stringify({
          time: new Date(startedAt).toISOString(),
          client: clientAddress,
          host,
          port,
          result,
          bytesToUpstream,
          bytesFromUpstream,
          durationMs: deps.now() - startedAt,
        }),
      );
    };
    const release = () => {
      if (slot) {
        slot = false;
        active--;
      }
    };
    const refuse = (reason: Exclude<Reason, "allowed">): void => {
      release();
      log(reason);
      const [code, text] = STATUS[reason];
      if (client.writable) client.end(`HTTP/1.1 ${code} ${text}\r\nconnection: close\r\ncontent-length: 0\r\n\r\n`);
      else client.destroy();
    };

    client.on("error", () => {});

    const parsed = parseTarget(target);
    if (!parsed || !isValidHostname(parsed.host)) return refuse("invalid_host");
    host = normalizeHost(parsed.host);
    port = parsed.port;
    if (parsed.port !== 443) return refuse("port_not_allowed");
    if (!isHostAllowed(allowlist, host)) return refuse("host_not_allowed");
    if (active >= config.maxConnections) return refuse("too_many_connections");
    active++;
    slot = true;

    // Read the client while the upstream connects, so that a client that goes away is noticed.
    // Bytes it sends early are held (up to a limit) and sent once the tunnel is up.
    const early: Buffer[] = [];
    let earlyBytes = 0;
    const onEarlyData = (d: Buffer): void => {
      early.push(d);
      earlyBytes += d.length;
      if (earlyBytes > 64 * 1024) client.destroy();
    };
    client.on("data", onEarlyData);
    // The server allows half-open sockets, so a FIN is not a close; before the tunnel is up it means the client left.
    const onEarlyEnd = () => client.destroy();
    client.once("end", onEarlyEnd);

    let clientGone = false;
    client.once("close", () => {
      clientGone = true;
      upstream?.destroy();
      pending?.destroy();
    });

    void (async () => {
      let addresses: string[];
      try {
        addresses = await deps.lookup(host);
      } catch {
        return refuse("resolve_failed");
      }
      if (addresses.length === 0) return refuse("resolve_failed");
      if (addresses.some((a) => deps.isBlockedAddress(a))) return refuse("private_address");
      if (clientGone) {
        release();
        return log("connect_failed");
      }

      // Only addresses that passed the check are used.
      let connected: Socket | undefined;
      for (const address of addresses) {
        const s = deps.connect(address, 443);
        pending = s;
        const ok = await new Promise<boolean>((resolve) => {
          const timer = setTimeout(() => {
            s.destroy();
            resolve(false);
          }, config.connectTimeoutMs ?? 10_000);
          const end = (v: boolean) => {
            clearTimeout(timer);
            resolve(v);
          };
          s.once("connect", () => end(true));
          s.once("error", () => end(false));
          s.once("close", () => end(false));
        });
        pending = undefined;
        if (ok) {
          connected = s;
          break;
        }
        s.destroy();
        if (clientGone) break;
      }
      if (!connected || clientGone) {
        connected?.destroy();
        return refuse("connect_failed");
      }

      upstream = connected;
      upstream.removeAllListeners("error");
      upstream.removeAllListeners("close");
      client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      client.off("data", onEarlyData);
      client.off("end", onEarlyEnd);
      if (head.length > 0) upstream.write(head);
      for (const d of early) upstream.write(d);
      bytesToUpstream += earlyBytes;
      client.on("data", (d: Buffer) => (bytesToUpstream += d.length));
      upstream.on("data", (d: Buffer) => (bytesFromUpstream += d.length));
      client.setTimeout(config.idleTimeoutMs);
      upstream.setTimeout(config.idleTimeoutMs);

      let closed = 0;
      const onClosed = () => {
        if (++closed < 2) return;
        release();
        log("allowed");
      };
      const teardown = () => {
        client.destroy();
        upstream?.destroy();
      };
      for (const s of [client, upstream]) {
        s.once("close", onClosed);
        s.on("error", teardown);
        s.on("timeout", teardown);
      }
      // `end` from one side half-closes the other, so a finished request can still get its response.
      client.pipe(upstream);
      upstream.pipe(client);
    })();
  });

  return {
    server,
    reload,
    close: () =>
      new Promise<void>((resolve) => {
        clearInterval(timer);
        server.close(() => resolve());
        for (const s of sockets) s.destroy();
      }),
  };
}

/** The start-up line on stdout; JSON like every other line. */
export function listeningLine(port: number, now: number = Date.now()): string {
  return JSON.stringify({ time: new Date(now).toISOString(), event: "listening", port });
}
