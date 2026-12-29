// Fail closed: a direct connection to the internet must be refused or dropped before Pi starts.
import net from "node:net";

export const DEFAULT_PROBE = "1.1.1.1:443";

export interface ProbeDeps {
  /** Resolves true when the connection succeeded, false when refused, dropped or timed out. */
  connect: (host: string, port: number) => Promise<boolean>;
  sleep: (ms: number) => Promise<void>;
  now: () => number;
}

export function parseTarget(target: string): { host: string; port: number } {
  const i = target.lastIndexOf(":");
  const port = Number(target.slice(i + 1));
  if (i <= 0 || !Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error("CENTAUR_EGRESS_PROBE must be host:port");
  }
  return { host: target.slice(0, i), port };
}

/** Returns true when the network is closed (go on), false when connections still succeed after the wait. */
export async function networkIsClosed(
  target: string,
  deps: ProbeDeps,
  opts: { totalMs?: number; intervalMs?: number } = {},
): Promise<boolean> {
  const { host, port } = parseTarget(target);
  const totalMs = opts.totalMs ?? 30_000;
  const intervalMs = opts.intervalMs ?? 1_000;
  const start = deps.now();
  for (;;) {
    if (!(await deps.connect(host, port))) return true;
    if (deps.now() - start >= totalMs) return false;
    await deps.sleep(intervalMs);
  }
}

export const realProbeDeps: ProbeDeps = {
  connect: (host, port) =>
    new Promise((resolve) => {
      const socket = net.connect({ host, port });
      const done = (ok: boolean) => {
        socket.destroy();
        resolve(ok);
      };
      socket.setTimeout(2_000, () => done(false));
      socket.once("connect", () => done(true));
      socket.once("error", () => done(false));
    }),
  sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
  now: () => Date.now(),
};
