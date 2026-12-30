import { mkdtempSync, writeFileSync } from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import { createKubeClient, KubeError } from "../src/index.js";
import type { KubeObject, KubeTransport } from "../src/index.js";

interface Call { method: string; path: string; body?: unknown; contentType?: string | undefined }

function fake(responses: Array<{ status?: number; json?: unknown } | Error>) {
  const calls: Call[] = [];
  const transport: KubeTransport = async (method, p, body, contentType) => {
    calls.push({ method, path: p, body, contentType });
    const r = responses[calls.length - 1] ?? { status: 200, json: {} };
    if (r instanceof Error) throw r;
    return { status: r.status ?? 200, json: r.json };
  };
  return { calls, client: createKubeClient({ namespace: "centaur", transport }) };
}

const secret: KubeObject = { apiVersion: "v1", kind: "Secret", metadata: { name: "s1" }, stringData: { "git-token": "TOPSECRET" } };
const job = { metadata: { name: "j1", uid: "u-1" } };

describe("kube client calls", () => {
  test("create posts and returns the object", async () => {
    const { calls, client } = fake([{ status: 201, json: { metadata: { name: "s1" }, made: true } }]);
    expect(await client.createSecret(secret)).toMatchObject({ made: true });
    expect(calls).toEqual([{ method: "POST", path: "/api/v1/namespaces/centaur/secrets", body: secret, contentType: "application/json" }]);
  });

  test.each([
    ["createConfigMap", "/api/v1/namespaces/centaur/configmaps"],
    ["createJob", "/apis/batch/v1/namespaces/centaur/jobs"],
  ] as const)("%s uses its path", async (method, p) => {
    const { calls, client } = fake([{ status: 201, json: {} }]);
    await client[method]({ apiVersion: "x", kind: "X", metadata: { name: "o1" } });
    expect(calls[0]!.path).toBe(p);
  });

  test("a 409 reads and returns the existing object", async () => {
    const { calls, client } = fake([{ status: 409, json: { message: "exists" } }, { status: 200, json: { metadata: { name: "j1" }, old: true } }]);
    expect(await client.createJob({ apiVersion: "batch/v1", kind: "Job", metadata: { name: "j1" } })).toMatchObject({ old: true });
    expect(calls.map((c) => `${c.method} ${c.path}`)).toEqual(["POST /apis/batch/v1/namespaces/centaur/jobs", "GET /apis/batch/v1/namespaces/centaur/jobs/j1"]);
  });

  test("getJob returns undefined on 404 and fails on other errors", async () => {
    expect(await fake([{ status: 404 }]).client.getJob("j1")).toBeUndefined();
    expect(await fake([{ json: { metadata: { name: "j1" } } }]).client.getJob("j1")).toMatchObject({ metadata: { name: "j1" } });
    await expect(fake([{ status: 500, json: { message: "boom" } }]).client.getJob("j1")).rejects.toThrow("getJob j1: status 500: boom");
  });

  test("list calls send the encoded label selector", async () => {
    const sel = "app.kubernetes.io/managed-by=centaur,centaur-issue=65";
    const a = fake([{ json: { items: [{ metadata: { name: "a" } }] } }]);
    expect(await a.client.listJobs(sel)).toHaveLength(1);
    expect(a.calls[0]).toMatchObject({ method: "GET", path: `/apis/batch/v1/namespaces/centaur/jobs?labelSelector=${encodeURIComponent(sel)}` });
    const b = fake([{ json: {} }]);
    expect(await b.client.listPods(sel)).toEqual([]);
    expect(b.calls[0]!.path).toBe(`/api/v1/namespaces/centaur/pods?labelSelector=${encodeURIComponent(sel)}`);
  });

  test("replaceSecretData sends a merge patch with stringData", async () => {
    const { calls, client } = fake([{}]);
    await client.replaceSecretData("s1", { "git-token": "new" });
    expect(calls).toEqual([
      { method: "PATCH", path: "/api/v1/namespaces/centaur/secrets/s1", body: { stringData: { "git-token": "new" } }, contentType: "application/merge-patch+json" },
    ]);
  });

  test("deleteJob deletes in the background and treats 404 as done", async () => {
    const { calls, client } = fake([{ status: 404 }]);
    await client.deleteJob("j1");
    expect(calls).toEqual([
      { method: "DELETE", path: "/apis/batch/v1/namespaces/centaur/jobs/j1", body: { propagationPolicy: "Background" }, contentType: "application/json" },
    ]);
    await expect(fake([{ status: 403, json: { message: "forbidden" } }]).client.deleteJob("j1")).rejects.toThrow("deleteJob j1: status 403: forbidden");
  });

  test("setOwner patches ownerReferences as withOwner builds them", async () => {
    const { calls, client } = fake([{}, {}]);
    await client.setOwner("Secret", "s1", job);
    await client.setOwner("ConfigMap", "c1", job);
    const ref = [{ apiVersion: "batch/v1", kind: "Job", name: "j1", uid: "u-1", controller: false, blockOwnerDeletion: false }];
    expect(calls).toEqual([
      { method: "PATCH", path: "/api/v1/namespaces/centaur/secrets/s1", body: { metadata: { ownerReferences: ref } }, contentType: "application/merge-patch+json" },
      { method: "PATCH", path: "/api/v1/namespaces/centaur/configmaps/c1", body: { metadata: { ownerReferences: ref } }, contentType: "application/merge-patch+json" },
    ]);
    await expect(client.setOwner("Secret", "s1", { metadata: { name: "j1" } })).rejects.toThrow("metadata.uid");
  });

  test("path segments are encoded", async () => {
    const { calls, client } = fake([{ status: 404 }]);
    await client.getJob("a/b?c");
    expect(calls[0]!.path).toBe("/apis/batch/v1/namespaces/centaur/jobs/a%2Fb%3Fc");
  });

  test("errors name method, object and status, and never leak data, bodies or tokens", async () => {
    const { client } = fake([{ status: 422, json: { message: "invalid", details: { data: "TOPSECRET" } } }]);
    const e = await client.createSecret(secret).catch((x: unknown) => x as KubeError);
    expect(e).toBeInstanceOf(KubeError);
    expect(e.message).toBe("createSecret Secret s1: status 422: invalid");
    expect(e.status).toBe(422);
    expect(e.message).not.toContain("TOPSECRET");
    const net = await fake([new Error("connect ECONNREFUSED")]).client.createSecret(secret).catch((x: unknown) => x as KubeError);
    expect(net.message).toBe("createSecret Secret s1: request failed: connect ECONNREFUSED");
  });
});

describe("kube client connection", () => {
  const servers: http.Server[] = [];
  afterEach(() => { servers.splice(0).forEach((s) => s.close()); });

  function serve(seen: Array<{ method?: string | undefined; url?: string | undefined; auth?: string | undefined; type?: string | undefined; body: string }>) {
    const server = http.createServer((req, res) => {
      let body = "";
      req.on("data", (c) => (body += c));
      req.on("end", () => {
        seen.push({ method: req.method, url: req.url, auth: req.headers.authorization, type: req.headers["content-type"], body });
        res.setHeader("content-type", "application/json");
        res.end(JSON.stringify({ metadata: { name: "j1" } }));
      });
    });
    servers.push(server);
    return new Promise<string>((resolve) => server.listen(0, "127.0.0.1", () => resolve(`http://127.0.0.1:${(server.address() as AddressInfo).port}`)));
  }

  test("through kubectl proxy: plain http to localhost, no token", async () => {
    const seen: Parameters<typeof serve>[0] = [];
    const client = createKubeClient({ baseUrl: await serve(seen), namespace: "centaur" });
    expect(await client.getJob("j1")).toMatchObject({ metadata: { name: "j1" } });
    await client.replaceSecretData("s1", { a: "b" });
    expect(seen[0]).toMatchObject({ method: "GET", url: "/apis/batch/v1/namespaces/centaur/jobs/j1", auth: undefined });
    expect(seen[1]).toMatchObject({ method: "PATCH", type: "application/merge-patch+json", body: '{"stringData":{"a":"b"}}' });
  });

  test("with a service account dir: namespace from file, and the token is read again on each request", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "sa-"));
    writeFileSync(path.join(dir, "token"), "tok-1\n");
    writeFileSync(path.join(dir, "ca.crt"), "not used for http");
    writeFileSync(path.join(dir, "namespace"), "from-file\n");
    const seen: Parameters<typeof serve>[0] = [];
    const client = createKubeClient({ baseUrl: await serve(seen), serviceAccountDir: dir });
    expect(client.namespace).toBe("from-file");
    await client.getJob("j1");
    writeFileSync(path.join(dir, "token"), "tok-2\n");
    await client.getJob("j1");
    expect(seen.map((s) => s.auth)).toEqual(["Bearer tok-1", "Bearer tok-2"]);
    expect(seen[0]!.url).toBe("/apis/batch/v1/namespaces/from-file/jobs/j1");
  });

  test("rejects http that isn't localhost, and bad URLs", () => {
    for (const url of ["http://example.com:8001", "http://10.0.0.1", "http://localhost@evil.com", "ftp://127.0.0.1", "nonsense"]) {
      expect(() => createKubeClient({ baseUrl: url, namespace: "centaur" }), url).toThrow(KubeError);
    }
    expect(() => createKubeClient({ baseUrl: "http://localhost:8001", namespace: "centaur" })).not.toThrow();
    expect(() => createKubeClient({ baseUrl: "https://example.com", namespace: "centaur" })).not.toThrow();
  });

  test("needs a namespace unless it can read one", () => {
    expect(() => createKubeClient({ baseUrl: "http://127.0.0.1:8001" })).toThrow("namespace: required");
    expect(() => createKubeClient({ transport: async () => ({ status: 200, json: {} }) })).toThrow("namespace: required");
  });
});

describe("replaceSecretData with annotations", () => {
  test("sets stringData and metadata.annotations in one patch", async () => {
    const { calls, client } = fake([{}]);
    await client.replaceSecretData("s1", { "git-token": "new" }, { "centaur-token-expires": "2026-03-01T11:00:00.000Z" });
    expect(calls).toEqual([
      { method: "PATCH", path: "/api/v1/namespaces/centaur/secrets/s1", body: { stringData: { "git-token": "new" }, metadata: { annotations: { "centaur-token-expires": "2026-03-01T11:00:00.000Z" } } }, contentType: "application/merge-patch+json" },
    ]);
  });
});
