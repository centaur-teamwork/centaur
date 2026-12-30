import { readFileSync } from "node:fs";
import http from "node:http";
import https from "node:https";
import { withOwner } from "./job-resources.js";
import type { KubeObject } from "./job-resources.js";

/** Sends one request to the Kubernetes API. `json` is the parsed response body, or undefined if there is none or it isn't JSON. */
export type KubeTransport = (method: string, path: string, body?: unknown, contentType?: string) => Promise<{ status: number; json: unknown }>;

export interface KubeClientOptions {
  /** Defaults to the contents of `<serviceAccountDir>/namespace`. */
  namespace?: string;
  /**
   * Leave unset to use the API in the cluster (`https://kubernetes.default.svc`, with the service account token and CA).
   * Set it for `kubectl proxy`, for example `http://127.0.0.1:8001`: no token is sent. Plain http is allowed only for 127.0.0.1 and localhost.
   */
  baseUrl?: string;
  /** Where the token, `ca.crt` and `namespace` files are. Defaults to the standard in-cluster path. Given with `baseUrl`, the token is sent too. */
  serviceAccountDir?: string;
  /** Replaces the real transport (for tests). Then `namespace` is required. */
  transport?: KubeTransport;
}

export interface KubeClient {
  readonly namespace: string;
  createConfigMap(obj: KubeObject): Promise<KubeObject>;
  createSecret(obj: KubeObject): Promise<KubeObject>;
  createJob(obj: KubeObject): Promise<KubeObject>;
  getJob(name: string): Promise<KubeObject | undefined>;
  getSecret(name: string): Promise<KubeObject | undefined>;
  listJobs(labelSelector: string): Promise<KubeObject[]>;
  listPods(labelSelector: string): Promise<KubeObject[]>;
  /** Replaces the Secret's data; `annotations`, when given, are set in the same patch. */
  replaceSecretData(name: string, stringData: Record<string, string>, annotations?: Record<string, string>): Promise<void>;
  deleteJob(name: string): Promise<void>;
  setOwner(kind: "ConfigMap" | "Secret", name: string, job: { metadata?: { name?: unknown; uid?: unknown } }): Promise<void>;
}

/** A failed call. The message names the method, the object and the status, with the API's message; never data, bodies or tokens. */
export class KubeError extends Error {
  constructor(message: string, readonly status?: number) {
    super(message);
    this.name = "KubeError";
  }
}

const DEFAULT_DIR = "/var/run/secrets/kubernetes.io/serviceaccount";
const IN_CLUSTER_URL = "https://kubernetes.default.svc";
const JSON_TYPE = "application/json";
const MERGE_PATCH = "application/merge-patch+json";

type Obj = Record<string, unknown>;

function isObj(v: unknown): v is Obj {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function parseBaseUrl(text: string): URL {
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    throw new KubeError("baseUrl: not a valid URL");
  }
  if (url.protocol === "https:") return url;
  if (url.protocol === "http:" && (url.hostname === "127.0.0.1" || url.hostname === "localhost")) return url;
  throw new KubeError("baseUrl: must be https://, or http:// only for 127.0.0.1 and localhost");
}

function realTransport(base: URL, tokenPath: string | undefined, caPath: string | undefined): KubeTransport {
  const secure = base.protocol === "https:";
  const ca = secure && caPath !== undefined ? readFileSync(caPath) : undefined;
  return (method, path, body, contentType) =>
    new Promise((resolve, reject) => {
      const payload = body === undefined ? undefined : Buffer.from(JSON.stringify(body));
      const headers: Record<string, string | number> = { Accept: JSON_TYPE };
      if (tokenPath !== undefined) headers["Authorization"] = `Bearer ${readFileSync(tokenPath, "utf8").trim()}`; // read each time: it rotates
      if (payload) {
        headers["Content-Type"] = contentType ?? JSON_TYPE;
        headers["Content-Length"] = payload.length;
      }
      const prefix = base.pathname.replace(/\/+$/, "");
      const req = (secure ? https : http).request(
        { protocol: base.protocol, hostname: base.hostname, port: base.port || undefined, method, path: prefix + path, headers, ...(ca ? { ca } : {}) },
        (res) => {
          const chunks: Buffer[] = [];
          res.on("data", (c: Buffer) => chunks.push(c));
          res.on("error", reject);
          res.on("end", () => {
            const text = Buffer.concat(chunks).toString("utf8");
            let json: unknown;
            try {
              json = text === "" ? undefined : JSON.parse(text);
            } catch {
              json = undefined;
            }
            resolve({ status: res.statusCode ?? 0, json });
          });
        },
      );
      req.setTimeout(30_000, () => req.destroy(new Error("request timed out")));
      req.on("error", reject);
      if (payload) req.write(payload);
      req.end();
    });
}

export function createKubeClient(opts: KubeClientOptions = {}): KubeClient {
  const dir = opts.serviceAccountDir ?? DEFAULT_DIR;
  const inCluster = opts.baseUrl === undefined;
  const useFiles = inCluster || opts.serviceAccountDir !== undefined;
  let namespace = opts.namespace;
  if (namespace === undefined) {
    if (opts.transport || !useFiles) throw new KubeError("namespace: required");
    namespace = readFileSync(`${dir}/namespace`, "utf8").trim();
  }
  if (namespace === "") throw new KubeError("namespace: must not be empty");
  if (!/^[a-z0-9]([-a-z0-9]{0,61}[a-z0-9])?$/.test(namespace)) throw new KubeError("namespace: not a valid Kubernetes namespace");
  const ns = namespace;

  const transport =
    opts.transport ??
    realTransport(parseBaseUrl(opts.baseUrl ?? IN_CLUSTER_URL), useFiles ? `${dir}/token` : undefined, useFiles ? `${dir}/ca.crt` : undefined);

  const core = `/api/v1/namespaces/${encodeURIComponent(ns)}`;
  const batch = `/apis/batch/v1/namespaces/${encodeURIComponent(ns)}`;
  const seg = encodeURIComponent;

  /** Sends a request. Failures name `what` and the status, plus the API's message. */
  async function call(what: string, method: string, path: string, body?: unknown, contentType?: string, okStatuses: readonly number[] = []) {
    let res: { status: number; json: unknown };
    try {
      res = await transport(method, path, body, contentType);
    } catch (e) {
      throw new KubeError(`${what}: request failed: ${(e as Error).message}`);
    }
    if ((res.status >= 200 && res.status < 300) || okStatuses.includes(res.status)) return res;
    const msg = isObj(res.json) && typeof res.json["message"] === "string" ? `: ${res.json["message"].slice(0, 500)}` : "";
    throw new KubeError(`${what}: status ${res.status}${msg}`, res.status);
  }

  function asObject(what: string, json: unknown): KubeObject {
    if (!isObj(json)) throw new KubeError(`${what}: the API returned no object`);
    return json as KubeObject;
  }

  function nameOf(what: string, obj: KubeObject): string {
    const n = isObj(obj?.metadata) ? obj.metadata["name"] : undefined;
    if (typeof n !== "string" || n === "") throw new KubeError(`${what}: the object has no metadata.name`);
    return n;
  }

  /** POST; on 409 read and return the existing object. */
  async function create(method: string, collection: string, obj: KubeObject, what: string): Promise<KubeObject> {
    const name = nameOf(method, obj);
    const label = `${method} ${what} ${name}`;
    const res = await call(label, "POST", collection, obj, JSON_TYPE, [409]);
    if (res.status !== 409) return asObject(label, res.json);
    const existing = await call(`${method} ${what} ${name} (reading the existing object)`, "GET", `${collection}/${seg(name)}`);
    return asObject(label, existing.json);
  }

  async function list(method: string, path: string, selector: string): Promise<KubeObject[]> {
    const res = await call(`${method} ${selector}`, "GET", `${path}?labelSelector=${seg(selector)}`);
    const items = isObj(res.json) ? res.json["items"] : undefined;
    if (items === undefined || items === null) return [];
    if (!Array.isArray(items)) throw new KubeError(`${method} ${selector}: the API returned no list`);
    return items as KubeObject[];
  }

  return {
    namespace: ns,
    createConfigMap: (obj) => create("createConfigMap", `${core}/configmaps`, obj, "ConfigMap"),
    createSecret: (obj) => create("createSecret", `${core}/secrets`, obj, "Secret"),
    createJob: (obj) => create("createJob", `${batch}/jobs`, obj, "Job"),
    async getJob(name) {
      const what = `getJob ${name}`;
      const res = await call(what, "GET", `${batch}/jobs/${seg(name)}`, undefined, undefined, [404]);
      return res.status === 404 ? undefined : asObject(what, res.json);
    },
    async getSecret(name) {
      const what = `getSecret ${name}`;
      const res = await call(what, "GET", `${core}/secrets/${seg(name)}`, undefined, undefined, [404]);
      return res.status === 404 ? undefined : asObject(what, res.json);
    },
    listJobs: (selector) => list("listJobs", `${batch}/jobs`, selector),
    listPods: (selector) => list("listPods", `${core}/pods`, selector),
    async replaceSecretData(name, stringData, annotations) {
      const body = annotations === undefined ? { stringData } : { stringData, metadata: { annotations } };
      await call(`replaceSecretData ${name}`, "PATCH", `${core}/secrets/${seg(name)}`, body, MERGE_PATCH);
    },
    async deleteJob(name) {
      await call(`deleteJob ${name}`, "DELETE", `${batch}/jobs/${seg(name)}`, { propagationPolicy: "Background" }, JSON_TYPE, [404]);
    },
    async setOwner(kind, name, job) {
      const what = `setOwner ${kind} ${name}`;
      if (kind !== "ConfigMap" && kind !== "Secret") throw new KubeError(`${what}: kind must be ConfigMap or Secret`);
      const owned = withOwner<KubeObject>({ apiVersion: "v1", kind, metadata: { name } }, job);
      const path = `${core}/${kind === "ConfigMap" ? "configmaps" : "secrets"}/${seg(name)}`;
      await call(what, "PATCH", path, { metadata: { ownerReferences: owned.metadata["ownerReferences"] } }, MERGE_PATCH);
    },
  };
}
