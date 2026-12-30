import { createPrivateKey, createSign } from "node:crypto";
import type { Access } from "./role.js";

const API = "https://api.github.com";
const REPOSITORY = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;

export type TokenPermissions = Record<string, "read" | "write">;

export interface InstallationTokenOptions {
  appId: string;
  privateKeyPem: string;
  /** `owner/name` */
  repository: string;
  permissions?: TokenPermissions;
  fetch?: typeof fetch;
  now?: Date;
}

const b64url = (data: string | Buffer): string => Buffer.from(data).toString("base64url");

/** A GitHub App JWT, signed RS256. `iat` is 60 s before `now` (clock skew); `exp` is 9 minutes after. */
export function appJwt(appId: string, privateKeyPem: string, now: Date): string {
  const seconds = Math.floor(now.getTime() / 1000);
  const header = b64url(JSON.stringify({ alg: "RS256", typ: "JWT" }));
  const payload = b64url(JSON.stringify({ iat: seconds - 60, exp: seconds + 540, iss: appId }));
  const input = `${header}.${payload}`;
  try {
    const key = createPrivateKey(privateKeyPem);
    if (key.asymmetricKeyType !== "rsa") throw new Error("not RSA");
    const signer = createSign("RSA-SHA256");
    signer.update(input);
    return `${input}.${signer.sign(key).toString("base64url")}`;
  } catch {
    // Never include the underlying error: it can echo parts of the key.
    throw new Error("the private key is not a valid RSA private key in PEM format");
  }
}

const BASE_PERMISSIONS: TokenPermissions = {
  contents: "read",
  issues: "write",
  pull_requests: "read",
  checks: "read",
  actions: "read",
  metadata: "read",
};

/** The permissions a token gets for each access level. No level includes `workflows` or `administration`. */
export function accessPermissions(access: Access): TokenPermissions {
  switch (access) {
    case "comment":
      return { ...BASE_PERMISSIONS };
    case "review":
      return { ...BASE_PERMISSIONS, pull_requests: "write" };
    case "code":
      return { ...BASE_PERMISSIONS, contents: "write", pull_requests: "write" };
    default:
      throw new Error(`unknown access level ${JSON.stringify(access)}`);
  }
}

async function call(
  doFetch: typeof fetch,
  secrets: string[],
  method: string,
  path: string,
  bearer: string,
  body?: unknown,
  okStatuses: number[] = [],
): Promise<Response> {
  const headers: Record<string, string> = {
    Authorization: `Bearer ${bearer}`,
    Accept: "application/vnd.github+json",
    "X-GitHub-Api-Version": "2022-11-28",
    "User-Agent": "centaur-orchestrator",
  };
  const init: RequestInit = { method, headers };
  if (body !== undefined) {
    headers["Content-Type"] = "application/json";
    init.body = JSON.stringify(body);
  }
  const response = await doFetch(`${API}${path}`, init);
  if (response.ok || okStatuses.includes(response.status)) return response;
  let message = "";
  try {
    const raw = (await response.json()) as { message?: unknown };
    if (typeof raw.message === "string") message = raw.message;
  } catch {
    // no JSON body
  }
  for (const s of secrets) if (s !== "") message = message.split(s).join("[redacted]");
  throw new Error(`GitHub ${method} ${path} failed with status ${response.status}${message === "" ? "" : `: ${message}`}`);
}

/** Creates an installation token limited to one repository and, if given, to `permissions`. */
export async function installationToken(opts: InstallationTokenOptions): Promise<{ token: string; expiresAt: Date }> {
  const { appId, privateKeyPem, repository, permissions } = opts;
  if (!REPOSITORY.test(repository) || repository.split("/").some((p) => p === "." || p === "..")) {
    throw new Error(`repository must be "owner/name", got ${JSON.stringify(repository)}`);
  }
  const doFetch = opts.fetch ?? fetch;
  const jwt = appJwt(appId, privateKeyPem, opts.now ?? new Date());
  const secrets = [jwt, privateKeyPem];
  const name = repository.split("/")[1]!;

  const installation = (await (await call(doFetch, secrets, "GET", `/repos/${repository}/installation`, jwt)).json()) as { id?: unknown };
  if (typeof installation.id !== "number" || !Number.isSafeInteger(installation.id) || installation.id <= 0) {
    throw new Error(`GitHub returned no installation id for ${repository}`);
  }
  const body: { repositories: string[]; permissions?: TokenPermissions } = { repositories: [name] };
  if (permissions !== undefined) body.permissions = permissions;
  const created = (await (
    await call(doFetch, secrets, "POST", `/app/installations/${installation.id}/access_tokens`, jwt, body)
  ).json()) as { token?: unknown; expires_at?: unknown };
  const expiresAt = typeof created.expires_at === "string" ? new Date(created.expires_at) : undefined;
  if (typeof created.token !== "string" || created.token === "" || expiresAt === undefined || Number.isNaN(expiresAt.getTime())) {
    throw new Error("GitHub returned an incomplete installation token response");
  }
  return { token: created.token, expiresAt };
}

/** Revokes an installation token. A token that is already invalid (401) counts as revoked. */
export async function revokeToken(token: string, doFetch: typeof fetch = fetch): Promise<void> {
  await call(doFetch, [token], "DELETE", "/installation/token", token, undefined, [401]);
}
