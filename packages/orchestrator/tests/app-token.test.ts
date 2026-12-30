import { generateKeyPairSync, createVerify } from "node:crypto";
import { describe, expect, test } from "vitest";
import { accessPermissions, appJwt, installationToken, revokeToken } from "../src/index.js";

const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const PEM = privateKey.export({ type: "pkcs8", format: "pem" }).toString();
const NOW = new Date("2026-03-01T12:00:00Z");
const SECS = NOW.getTime() / 1000;
const TOKEN = "ghs_secret_token_123";

interface Recorded {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: string | undefined;
}

function fake(responses: Array<{ status?: number; body?: unknown }>) {
  const calls: Recorded[] = [];
  const f = (async (url: string, init: RequestInit) => {
    calls.push({ url, method: init.method!, headers: init.headers as Record<string, string>, body: init.body as string | undefined });
    const r = responses[calls.length - 1] ?? {};
    return new Response(r.status === 204 ? null : JSON.stringify(r.body ?? {}), { status: r.status ?? 200 });
  }) as unknown as typeof fetch;
  return { calls, f };
}

const decode = (s: string) => JSON.parse(Buffer.from(s, "base64url").toString());

describe("appJwt", () => {
  test("verifies with the public key and has the right claims", () => {
    const jwt = appJwt("12345", PEM, NOW);
    const [h, p, s] = jwt.split(".") as [string, string, string];
    expect(decode(h)).toEqual({ alg: "RS256", typ: "JWT" });
    expect(decode(p)).toEqual({ iat: SECS - 60, exp: SECS + 540, iss: "12345" });
    const v = createVerify("RSA-SHA256");
    v.update(`${h}.${p}`);
    expect(v.verify(publicKey, Buffer.from(s, "base64url"))).toBe(true);
  });

  test("rejects a bad key without echoing it", () => {
    const bad = "-----BEGIN PRIVATE KEY-----\nSECRETKEYMATERIAL\n-----END PRIVATE KEY-----";
    expect(() => appJwt("1", bad, NOW)).toThrow(/RSA private key/);
    try {
      appJwt("1", bad, NOW);
    } catch (e) {
      expect(String(e)).not.toContain("SECRETKEYMATERIAL");
    }
    expect(() => appJwt("1", "not a key", NOW)).toThrow(/RSA private key/);
  });

  test("rejects a non-RSA key", () => {
    const ec = generateKeyPairSync("ec", { namedCurve: "P-256" }).privateKey.export({ type: "pkcs8", format: "pem" }).toString();
    expect(() => appJwt("1", ec, NOW)).toThrow(/RSA private key/);
  });
});

describe("accessPermissions", () => {
  const base = { contents: "read", issues: "write", pull_requests: "read", checks: "read", actions: "read", metadata: "read" };
  test("comment", () => expect(accessPermissions("comment")).toEqual(base));
  test("review", () => expect(accessPermissions("review")).toEqual({ ...base, pull_requests: "write" }));
  test("code", () => expect(accessPermissions("code")).toEqual({ ...base, contents: "write", pull_requests: "write" }));
  test("never workflows or administration", () => {
    for (const a of ["comment", "review", "code"] as const) {
      expect(Object.keys(accessPermissions(a))).not.toContain("workflows");
      expect(Object.keys(accessPermissions(a))).not.toContain("administration");
    }
  });
});

describe("installationToken", () => {
  const ok = [{ body: { id: 99 } }, { status: 201, body: { token: TOKEN, expires_at: "2026-03-01T13:00:00Z" } }];

  test("finds the installation, then creates a limited token", async () => {
    const { calls, f } = fake(ok);
    const perms = accessPermissions("comment");
    const r = await installationToken({ appId: "7", privateKeyPem: PEM, repository: "o/r", permissions: perms, fetch: f, now: NOW });
    expect(r).toEqual({ token: TOKEN, expiresAt: new Date("2026-03-01T13:00:00Z") });
    expect(calls.map((c) => [c.method, c.url])).toEqual([
      ["GET", "https://api.github.com/repos/o/r/installation"],
      ["POST", "https://api.github.com/app/installations/99/access_tokens"],
    ]);
    const jwt = appJwt("7", PEM, NOW);
    for (const c of calls) {
      expect(c.headers["Authorization"]).toBe(`Bearer ${jwt}`);
      expect(c.headers["Accept"]).toBe("application/vnd.github+json");
      expect(c.headers["X-GitHub-Api-Version"]).toBe("2022-11-28");
      expect(c.headers["User-Agent"]).toBeTruthy();
    }
    expect(calls[0]!.body).toBeUndefined();
    expect(JSON.parse(calls[1]!.body!)).toEqual({ repositories: ["r"], permissions: perms });
  });

  test("without permissions sends only repositories", async () => {
    const { calls, f } = fake(ok);
    await installationToken({ appId: "7", privateKeyPem: PEM, repository: "o/r", fetch: f, now: NOW });
    expect(JSON.parse(calls[1]!.body!)).toEqual({ repositories: ["r"] });
  });

  test("errors carry status and message but no secrets", async () => {
    const { f } = fake([{ status: 404, body: { message: `Not Found ${PEM} ${TOKEN}` } }]);
    const err = await installationToken({ appId: "7", privateKeyPem: PEM, repository: "o/r", fetch: f, now: NOW }).catch((e) => e);
    expect(err.message).toMatch(/404/);
    expect(err.message).toMatch(/Not Found/);
    expect(err.message).not.toContain(appJwt("7", PEM, NOW));
    expect(err.message).not.toContain("BEGIN");
  });

  test("failure creating the token", async () => {
    const { f } = fake([{ body: { id: 99 } }, { status: 422, body: { message: "Validation Failed" } }]);
    await expect(installationToken({ appId: "7", privateKeyPem: PEM, repository: "o/r", fetch: f, now: NOW })).rejects.toThrow(/422.*Validation Failed/);
  });

  test("bad repository and bad responses", async () => {
    const { f } = fake([]);
    await expect(installationToken({ appId: "7", privateKeyPem: PEM, repository: "../x", fetch: f })).rejects.toThrow(/owner\/name/);
    const bad = fake([{ body: {} }]);
    await expect(installationToken({ appId: "7", privateKeyPem: PEM, repository: "o/r", fetch: bad.f })).rejects.toThrow(/installation id/);
    const bad2 = fake([{ body: { id: 1 } }, { body: { token: TOKEN } }]);
    await expect(installationToken({ appId: "7", privateKeyPem: PEM, repository: "o/r", fetch: bad2.f })).rejects.toThrow(/incomplete/);
  });
});

describe("revokeToken", () => {
  test("204 succeeds, with the token as bearer", async () => {
    const { calls, f } = fake([{ status: 204 }]);
    await revokeToken(TOKEN, f);
    expect(calls[0]!.method).toBe("DELETE");
    expect(calls[0]!.url).toBe("https://api.github.com/installation/token");
    expect(calls[0]!.headers["Authorization"]).toBe(`Bearer ${TOKEN}`);
    expect(calls[0]!.headers["Accept"]).toBe("application/vnd.github+json");
  });
  test("401 counts as success", async () => {
    await expect(revokeToken(TOKEN, fake([{ status: 401, body: { message: "Bad credentials" } }]).f)).resolves.toBeUndefined();
  });
  test("500 throws without the token", async () => {
    const err = await revokeToken(TOKEN, fake([{ status: 500, body: { message: `oops ${TOKEN}` } }]).f).catch((e) => e);
    expect(err.message).toMatch(/500/);
    expect(err.message).not.toContain(TOKEN);
  });
});
