// Reads the environment and starts the egress proxy.
import { createEgressProxy, listeningLine } from "./proxy.js";

function intFromEnv(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw === "") return fallback;
  const n = Number(raw);
  if (!Number.isInteger(n) || n <= 0) {
    console.error(`${name} must be a positive integer, got ${JSON.stringify(raw)}`);
    process.exit(1);
  }
  return n;
}

const port = intFromEnv("CENTAUR_PORT", 3128);
const proxy = createEgressProxy({
  allowedHostsFile: process.env["CENTAUR_ALLOWED_HOSTS_FILE"] || undefined,
  maxConnections: intFromEnv("CENTAUR_MAX_CONNECTIONS", 200),
  idleTimeoutMs: intFromEnv("CENTAUR_IDLE_TIMEOUT_MS", 10 * 60 * 1000),
  headTimeoutMs: 10_000,
  reloadIntervalMs: 15_000,
  connectTimeoutMs: 10_000,
});
proxy.server.listen(port, () => console.log(listeningLine(port)));

for (const sig of ["SIGTERM", "SIGINT"] as const) {
  process.on(sig, () => void proxy.close().then(() => process.exit(0)));
}
