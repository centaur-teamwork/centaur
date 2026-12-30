// A loopback pass-through to the AI proxy. It lets the runner see the proxy's own JSON error (status and
// `error.message`) without reading Pi's output. It forwards requests unchanged and never logs headers or bodies.
import http from "node:http";
import https from "node:https";
import type { AddressInfo } from "node:net";

export type ProxyOutcome =
  | { kind: "ok" }
  | { kind: "refused"; status: number; type?: string; message?: string }
  | { kind: "unreachable"; code?: string };

export interface Relay {
  url: string;
  lastOutcome(): ProxyOutcome | undefined;
  close(): Promise<void>;
}

const MAX_BODY = 64 * 1024;
const MAX_FIELD = 200;

function parseError(body: string): { type?: string; message?: string } {
  try {
    const e = (JSON.parse(body) as { error?: unknown }).error;
    if (typeof e !== "object" || e === null) return {};
    const { type, message } = e as { type?: unknown; message?: unknown };
    if (typeof type !== "string" || typeof message !== "string") return {};
    return { type: type.slice(0, MAX_FIELD), message: message.slice(0, MAX_FIELD) };
  } catch {
    return {};
  }
}

export async function startRelay(opts: { target: string; listenHost?: string }): Promise<Relay> {
  const target = new URL(opts.target);
  const client = target.protocol === "https:" ? https : http;
  const prefix = target.pathname.replace(/\/+$/, "");
  let last: ProxyOutcome | undefined;

  const server = http.createServer((req, res) => {
    const out = client.request(
      {
        protocol: target.protocol,
        hostname: target.hostname,
        port: target.port,
        method: req.method,
        path: req.url,
        headers: { ...req.headers, host: target.host },
      },
      (up) => {
        const status = up.statusCode ?? 502;
        res.writeHead(status, up.headers);
        const isJson = /json/i.test(String(up.headers["content-type"] ?? ""));
        const capture = status >= 400 && isJson;
        const chunks: Buffer[] = [];
        let size = 0;
        up.on("data", (c: Buffer) => {
          if (capture && size < MAX_BODY) {
            chunks.push(c);
            size += c.length;
          }
        });
        up.on("end", () => {
          if (status < 400) last = { kind: "ok" };
          else last = { kind: "refused", status, ...(capture ? parseError(Buffer.concat(chunks).toString("utf8")) : {}) };
        });
        up.pipe(res);
        up.on("error", () => res.destroy());
        res.on("close", () => up.destroy());
      },
    );
    out.on("error", (e: NodeJS.ErrnoException) => {
      const code = e.code !== undefined && /^[A-Z0-9_]{2,32}$/.test(e.code) ? e.code : undefined;
      last = { kind: "unreachable", ...(code !== undefined ? { code } : {}) };
      if (res.headersSent) {
        res.destroy();
        return;
      }
      res.writeHead(502, { "content-type": "application/json" });
      res.end(JSON.stringify({ type: "error", error: { type: "api_error", message: "[relay] AI proxy unreachable" } }));
    });
    res.on("close", () => out.destroy());
    req.pipe(out);
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, opts.listenHost ?? "127.0.0.1", () => resolve());
  });
  const port = (server.address() as AddressInfo).port;
  return {
    url: `http://127.0.0.1:${port}${prefix}`,
    lastOutcome: () => last,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}
