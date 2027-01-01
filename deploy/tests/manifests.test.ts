// Checks the manifests under deploy/ without a cluster: security settings, limits, network rules, no secrets.
import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { parseAllDocuments } from "yaml";

type Obj = Record<string, any>;

const deployDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function yamlFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const full = path.join(dir, name);
    if (statSync(full).isDirectory()) return name === "tests" ? [] : yamlFiles(full);
    return /\.ya?ml$/.test(name) ? [full] : [];
  });
}

interface Doc { file: string; obj: Obj }
const docs: Doc[] = yamlFiles(deployDir).flatMap((file) =>
  parseAllDocuments(readFileSync(file, "utf8")).map((d) => {
    expect(d.errors, `${file} parses`).toEqual([]);
    return { file: path.relative(deployDir, file), obj: d.toJS() as Obj };
  }),
).filter((d) => d.obj && typeof d.obj === "object");

const kustomization = docs.find((d) => d.obj["kind"] === "Kustomization")!;
const manifests = docs.filter((d) => d !== kustomization);
const DOCKERFILE = readFileSync(path.resolve(deployDir, "..", "packages", "orchestrator", "Dockerfile"), "utf8");
const JOB_FILE = path.join("agent-job", "job.yaml");

/** Pod spec of a workload, or undefined. */
function podSpec(obj: Obj): Obj | undefined {
  if (obj["kind"] === "Pod") return obj["spec"];
  return obj["spec"]?.["template"]?.["spec"];
}

const pods = manifests.flatMap((d) => {
  const spec = podSpec(d.obj);
  return spec ? [{ name: `${d.file} (${d.obj["kind"]} ${d.obj["metadata"]?.["name"]})`, spec }] : [];
});

// ---- Rules as pure functions of the manifest list, so the failure cases can be tested by changing a copy. ----
const ORCH = "centaur-orchestrator";
const MOUNT = "/etc/centaur/secrets";
const SECRET_KEYS = ["orchestrator-app.pem", "agent-app.pem", "orchestrator.key", "job-key-secret"];
const CONFIG_KEYS = [
  "CENTAUR_REPOSITORY", "CENTAUR_INTERVAL", "CENTAUR_ORCHESTRATOR_APP_ID", "CENTAUR_AGENT_APP_ID",
  "CENTAUR_ORCHESTRATOR_LOGIN", "CENTAUR_AGENT_LOGIN", "CENTAUR_AGENT_IMAGE", "CENTAUR_NAMESPACE", "CENTAUR_JOB_TEMPLATE",
  "CENTAUR_GIT_NAME", "CENTAUR_GIT_EMAIL", "CENTAUR_AI_PROXY_URL",
];
const PRIVATE = ["10.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16", "169.254.0.0/16", "100.64.0.0/10"];

const orchestratorDeployment = (ms: Doc[]) =>
  ms.find((d) => d.obj["kind"] === "Deployment" && d.obj["metadata"]?.["name"] === ORCH)?.obj;

/** Problems with who may mount a service account token. */
function podTokenProblems(ms: Doc[]): string[] {
  const problems: string[] = [];
  let tokenPods = 0;
  for (const d of ms) {
    const spec = podSpec(d.obj);
    if (!spec) continue;
    const who = `${d.obj["kind"]} ${d.obj["metadata"]?.["name"]}`;
    const isOrch = d.obj["kind"] === "Deployment" && d.obj["metadata"]?.["name"] === ORCH;
    const auto = spec["automountServiceAccountToken"];
    if (isOrch) {
      if (auto !== true) problems.push(`${who}: automountServiceAccountToken must be true`);
      if (spec["serviceAccountName"] !== ORCH) problems.push(`${who}: serviceAccountName must be ${ORCH}`);
      tokenPods++;
      continue;
    }
    if (auto !== false) problems.push(`${who}: must set automountServiceAccountToken: false`);
    if (spec["serviceAccountName"] === ORCH) problems.push(`${who}: must not use service account ${ORCH}`);
    const projected = ((spec["volumes"] ?? []) as Obj[]).some((v) =>
      ((v["projected"]?.["sources"] ?? []) as Obj[]).some((s) => s["serviceAccountToken"]),
    );
    if (projected) problems.push(`${who}: must not project a service account token`);
  }
  if (tokenPods !== 1) problems.push(`exactly one pod may mount a token, found ${tokenPods}`);
  return problems;
}

/** Problems with the orchestrator's Deployment, ConfigMap, Secret and network policy. */
function orchestratorProblems(ms: Doc[], dockerfile: string): string[] {
  const problems: string[] = [];
  const dep = orchestratorDeployment(ms);
  if (!dep) return ["no Deployment centaur-orchestrator"];
  const spec = dep["spec"]["template"]["spec"] as Obj;
  const c = (spec["containers"] as Obj[])[0]!;
  if (dep["spec"]["replicas"] !== 1) problems.push("replicas must be 1");
  if (dep["spec"]["strategy"]?.["type"] !== "Recreate") problems.push("strategy must be Recreate");
  if (c["command"] !== undefined) problems.push("must not override the image's entry point");
  const env = (c["env"] ?? []) as Obj[];
  for (const a of c["args"] as string[]) {
    for (const m of a.matchAll(/\$\(([A-Z_]+)\)/g)) {
      if (!env.some((e) => e["name"] === m[1])) problems.push(`args use $(${m[1]}) but env has no such entry`);
    }
  }
  if (JSON.stringify(c["args"]) !== JSON.stringify(["run", "--repo", "$(CENTAUR_REPOSITORY)", "--interval", "$(CENTAUR_INTERVAL)"])) {
    problems.push("args must be run --repo $(CENTAUR_REPOSITORY) --interval $(CENTAUR_INTERVAL)");
  }
  // ConfigMap
  const cm = ms.find((d) => d.obj["kind"] === "ConfigMap" && d.obj["metadata"]?.["name"] === ORCH)?.obj;
  if (!cm) problems.push("no ConfigMap centaur-orchestrator");
  else {
    const keys = Object.keys(cm["data"] ?? {}).sort();
    if (keys.join() !== [...CONFIG_KEYS].sort().join()) problems.push(`ConfigMap keys are ${keys.join(",")}`);
    for (const [k, v] of Object.entries(cm["data"] ?? {})) {
      if (/BEGIN|ghs_|ghp_|github_pat_|sk-ant/.test(String(v))) problems.push(`ConfigMap ${k} looks like a secret`);
    }
    const dest = /^COPY deploy\/agent-job\/job\.yaml (\S+)/m.exec(dockerfile)?.[1];
    if (!dest || cm["data"]?.["CENTAUR_JOB_TEMPLATE"] !== `/app/${dest}`) problems.push("CENTAUR_JOB_TEMPLATE must be where the Dockerfile copies the template");
  }
  if (!((c["envFrom"] ?? []) as Obj[]).some((e) => e["configMapRef"]?.["name"] === ORCH)) problems.push("envFrom must use the ConfigMap");
  for (const name of ["CENTAUR_REPOSITORY", "CENTAUR_INTERVAL"]) {
    const e = env.find((x) => x["name"] === name);
    if (e?.["valueFrom"]?.["configMapKeyRef"]?.["key"] !== name) problems.push(`${name} must come from the ConfigMap`);
  }
  // Secret
  const vol = ((spec["volumes"] ?? []) as Obj[]).find((v) => v["secret"]?.["secretName"] === ORCH);
  if (!vol) problems.push("no volume from Secret centaur-orchestrator");
  else {
    const items = ((vol["secret"]["items"] ?? []) as Obj[]).map((i) => i["key"]).sort();
    if (items.join() !== [...SECRET_KEYS].sort().join()) problems.push(`Secret items are ${items.join(",")}`);
    const mount = ((c["volumeMounts"] ?? []) as Obj[]).find((m) => m["name"] === vol["name"]);
    if (mount?.["mountPath"] !== MOUNT || mount?.["readOnly"] !== true) problems.push(`Secret must be mounted read-only at ${MOUNT}`);
    for (const n of ["CENTAUR_ORCHESTRATOR_KEY_FILE", "CENTAUR_AGENT_KEY_FILE", "CENTAUR_KEY_FILE", "CENTAUR_JOB_KEY_SECRET_FILE"]) {
      const v = String(env.find((e) => e["name"] === n)?.["value"] ?? "");
      if (!v.startsWith(`${MOUNT}/`) || !SECRET_KEYS.includes(v.slice(MOUNT.length + 1))) problems.push(`${n} must name a mounted Secret file`);
    }
  }
  if (ms.some((d) => d.obj["kind"] === "Secret" && d.obj["metadata"]?.["name"] === ORCH)) problems.push("a Secret named centaur-orchestrator must not be in the manifests");
  if (ms.filter((d) => d.obj["kind"] === "Secret").some((d) => d.obj["data"] || d.obj["stringData"])) problems.push("a Secret with data is in the manifests");
  // Network policy
  const selecting = ms.filter(
    (d) => d.obj["kind"] === "NetworkPolicy" && d.obj["spec"]["podSelector"]?.["matchLabels"]?.["app.kubernetes.io/name"] === ORCH,
  );
  if (selecting.length !== 1) problems.push(`exactly one policy must select the orchestrator, found ${selecting.length}`);
  for (const d of selecting) {
    const p = d.obj["spec"];
    if (p["ingress"] !== undefined) problems.push("the orchestrator's policy must have no ingress");
    if (!(p["policyTypes"] ?? []).includes("Ingress")) problems.push("policyTypes must include Ingress");
    const egress = (p["egress"] ?? []) as Obj[];
    const kinds = egress.map((r) => {
      const to = (r["to"] ?? []) as Obj[];
      const ports = ((r["ports"] ?? []) as Obj[]).map((x) => `${x["protocol"]}/${x["port"]}`).sort().join(",");
      if (to.length !== 1) return "bad";
      const t = to[0]!;
      if (t["podSelector"]?.["matchLabels"]?.["k8s-app"] === "kube-dns" && !t["ipBlock"]) return `dns:${ports}`;
      const ip = t["ipBlock"];
      if (ip?.["cidr"] === "0.0.0.0/0" && [...(ip["except"] ?? [])].sort().join() === [...PRIVATE].sort().join()) return `https:${ports}`;
      if (t["podSelector"]?.["matchLabels"]?.["app.kubernetes.io/name"] === "centaur-ai-proxy" && !ip && ports === "TCP/8080") return "ai-proxy";
      if (ip && /\/32$/.test(ip["cidr"]) && !ip["except"] && ports.split(",").length === 1 && ports.startsWith("TCP/")) return "api";
      return "bad";
    });
    if (kinds.sort().join("|") !== ["ai-proxy", "api", "dns:TCP/53,UDP/53", "https:TCP/443"].sort().join("|")) problems.push(`unexpected egress rules: ${kinds.join(", ")}`);
  }
  return problems;
}

function bytes(q: string | number): number {
  const m = /^(\d+(?:\.\d+)?)(Ki|Mi|Gi|Ti)?$/.exec(String(q));
  if (!m) throw new Error(`unsupported quantity ${q}`);
  const unit = { Ki: 1024, Mi: 1024 ** 2, Gi: 1024 ** 3, Ti: 1024 ** 4 }[m[2] as "Ki"] ?? 1;
  return Number(m[1]) * unit;
}

describe("deploy manifests", () => {
  it("finds the pods and the job template", () => {
    expect(pods.map((p) => p.name).join("\n")).toContain("agent-job");
    expect(pods.length).toBeGreaterThanOrEqual(3);
  });

  it("lists in the kustomization only files that exist, and not the job template", () => {
    const listed: string[] = kustomization.obj["resources"];
    for (const r of listed) expect(() => statSync(path.join(deployDir, r)), r).not.toThrow();
    expect(listed.map((r) => path.normalize(r))).not.toContain(JOB_FILE);
    expect(kustomization.obj["namespace"]).toBe("centaur");
  });

  it("enforces and warns Pod Security restricted at the latest version", () => {
    const ns = manifests.find((d) => d.obj["kind"] === "Namespace")!.obj;
    expect(ns["metadata"]["name"]).toBe("centaur");
    const l = ns["metadata"]["labels"];
    for (const mode of ["enforce", "warn"]) {
      expect(l[`pod-security.kubernetes.io/${mode}`]).toBe("restricted");
      expect(l[`pod-security.kubernetes.io/${mode}-version`]).toBe("latest");
    }
  });

  describe.each(pods)("pod $name", ({ spec }) => {
    it("has no service links", () => {
      expect(spec["enableServiceLinks"]).toBe(false);
    });

    it("sets non-root and seccomp RuntimeDefault on the pod", () => {
      expect(spec["securityContext"]?.["runAsNonRoot"]).toBe(true);
      expect(spec["securityContext"]?.["seccompProfile"]?.["type"]).toBe("RuntimeDefault");
    });

    it("hardens every container", () => {
      const containers: Obj[] = [...(spec["containers"] ?? []), ...(spec["initContainers"] ?? [])];
      expect(containers.length).toBeGreaterThan(0);
      for (const c of containers) {
        const sc = c["securityContext"] ?? {};
        expect(sc["allowPrivilegeEscalation"], `${c["name"]} allowPrivilegeEscalation`).toBe(false);
        expect(sc["readOnlyRootFilesystem"], `${c["name"]} readOnlyRootFilesystem`).toBe(true);
        expect(sc["capabilities"]?.["drop"], `${c["name"]} capabilities`).toEqual(["ALL"]);
        expect(sc["capabilities"]?.["add"], `${c["name"]} capabilities.add`).toBeUndefined();
        expect(sc["privileged"], `${c["name"]} privileged`).not.toBe(true);
        const nonRoot = sc["runAsNonRoot"] === true || spec["securityContext"]?.["runAsNonRoot"] === true;
        expect(nonRoot, `${c["name"]} runs as non-root`).toBe(true);
        const user = sc["runAsUser"] ?? spec["securityContext"]?.["runAsUser"];
        expect(user, `${c["name"]} runAsUser`).toBe(1000);
      }
    });

    it("sets resource requests and a memory limit on every container", () => {
      for (const c of [...(spec["containers"] ?? []), ...(spec["initContainers"] ?? [])]) {
        expect(c["resources"]?.["requests"]?.["cpu"], `${c["name"]} cpu request`).toBeDefined();
        expect(c["resources"]?.["requests"]?.["memory"], `${c["name"]} memory request`).toBeDefined();
        expect(c["resources"]?.["limits"]?.["memory"], `${c["name"]} memory limit`).toBeDefined();
      }
    });
  });

  describe("agent job template", () => {
    const job = manifests.find((d) => path.normalize(d.file) === JOB_FILE)!.obj;
    const spec = job["spec"]["template"]["spec"] as Obj;
    const container = spec["containers"][0] as Obj;
    const volume = (name: string) => (spec["volumes"] as Obj[]).find((v) => v["name"] === name)!;
    const sizeOf = (name: string) => bytes(volume(name)["emptyDir"]["sizeLimit"]);

    it("is a Job that runs once, with a deadline and no automatic cleanup", () => {
      expect(job["kind"]).toBe("Job");
      expect(job["spec"]["backoffLimit"]).toBe(0);
      expect(job["spec"]["activeDeadlineSeconds"]).toBeGreaterThan(0);
      // Centaur deletes its jobs itself, after posting the result or the note that ended them.
      expect(job["spec"]).not.toHaveProperty("ttlSecondsAfterFinished");
      expect(spec["enableServiceLinks"]).toBe(false);
      expect(job["spec"]["template"]["metadata"]["labels"]["app.kubernetes.io/name"]).toBe("centaur-agent-job");
    });

    it("gives home 1 GiB, work 4 GiB and tmp at least 2 GiB", () => {
      expect(sizeOf("home")).toBe(1024 ** 3);
      expect(sizeOf("work")).toBe(4 * 1024 ** 3);
      expect(sizeOf("tmp")).toBeGreaterThanOrEqual(2 * 1024 ** 3);
    });

    it("mounts tmp, and the ephemeral-storage limit covers all volumes", () => {
      expect((container["volumeMounts"] as Obj[]).some((m) => m["mountPath"] === "/tmp" && m["name"] === "tmp")).toBe(true);
      const sum = sizeOf("home") + sizeOf("work") + sizeOf("tmp");
      expect(bytes(container["resources"]["limits"]["ephemeral-storage"])).toBeGreaterThanOrEqual(sum);
    });

    it("mounts the GitHub token read-only at /var/run/centaur", () => {
      const m = (container["volumeMounts"] as Obj[]).find((x) => x["mountPath"] === "/var/run/centaur")!;
      expect(m["readOnly"]).toBe(true);
    });

    it("sends traffic through the egress proxy, except to the AI proxy", () => {
      const env = Object.fromEntries((container["env"] as Obj[]).map((e) => [e["name"], e["value"]]));
      for (const n of ["HTTPS_PROXY", "HTTP_PROXY", "https_proxy", "http_proxy"]) {
        expect(env[n]).toBe("http://centaur-egress-proxy:3128");
      }
      for (const n of ["NO_PROXY", "no_proxy"]) expect(env[n]).toContain("centaur-ai-proxy");
    });
  });

  describe("network policies", () => {
    const policies = manifests.filter((d) => d.obj["kind"] === "NetworkPolicy").map((d) => d.obj);
    const forApp = (app: string) =>
      policies.filter((p) => p["spec"]["podSelector"]?.["matchLabels"]?.["app.kubernetes.io/name"] === app);

    it("denies everything by default, in and out", () => {
      const deny = policies.find(
        (p) =>
          Object.keys(p["spec"]["podSelector"] ?? {}).length === 0 &&
          !p["spec"]["ingress"] &&
          !p["spec"]["egress"] &&
          [...p["spec"]["policyTypes"]].sort().join() === "Egress,Ingress",
      );
      expect(deny).toBeDefined();
    });

    it("lets agent jobs reach only DNS, the AI proxy on 8080 and the egress proxy on 3128", () => {
      const agent = forApp("centaur-agent-job");
      expect(agent).toHaveLength(1);
      expect(agent[0]!["spec"]["ingress"]).toBeUndefined();
      const rules = agent[0]!["spec"]["egress"] as Obj[];
      const summary = rules.map((r) => {
        expect(r["to"], "every egress rule has a destination").toHaveLength(1);
        const to = r["to"][0];
        expect(to["ipBlock"], "no ipBlock for agent jobs").toBeUndefined();
        const target = to["podSelector"]?.["matchLabels"]?.["app.kubernetes.io/name"] ?? to["podSelector"]?.["matchLabels"]?.["k8s-app"];
        const ports = (r["ports"] as Obj[]).map((p) => `${p["protocol"]}/${p["port"]}`).sort().join(",");
        return `${target}:${ports}`;
      });
      expect(summary.sort()).toEqual([
        "centaur-ai-proxy:TCP/8080",
        "centaur-egress-proxy:TCP/3128",
        "kube-dns:TCP/53,UDP/53",
      ].sort());
    });

    it("the AI proxy also accepts the orchestrator on 8080, and the orchestrator reaches it", () => {
      const [p] = forApp("centaur-ai-proxy");
      const ingress = p!["spec"]["ingress"] as Obj[];
      expect(ingress).toHaveLength(2);
      expect(ingress[1]!["from"]).toEqual([{ podSelector: { matchLabels: { "app.kubernetes.io/name": "centaur-orchestrator" } } }]);
      expect(ingress[1]!["ports"]).toEqual([{ protocol: "TCP", port: 8080 }]);
      const orch = forApp("centaur-orchestrator")[0]!["spec"]["egress"] as Obj[];
      expect(orch.some((r) => r["to"][0]["podSelector"]?.["matchLabels"]?.["app.kubernetes.io/name"] === "centaur-ai-proxy" && r["ports"][0]["port"] === 8080)).toBe(true);
    });

    it("the orchestrator's configmap points at the AI proxy service", () => {
      const cm = manifests.find((d) => d.obj["kind"] === "ConfigMap" && d.obj["metadata"]["name"] === ORCH)!.obj;
      expect(cm["data"]["CENTAUR_AI_PROXY_URL"]).toBe("http://centaur-ai-proxy:8080");
    });

    it.each([
      ["centaur-ai-proxy", 8080],
      ["centaur-egress-proxy", 3128],
    ])("%s accepts only agent jobs on its port, and reaches only DNS and 443 outside private ranges", (app, port) => {
      const [p] = forApp(app);
      const ingress = (p!["spec"]["ingress"] as Obj[]).slice(0, 1);
      expect(ingress).toHaveLength(1);
      expect(ingress[0]!["from"]).toEqual([{ podSelector: { matchLabels: { "app.kubernetes.io/name": "centaur-agent-job" } } }]);
      expect(ingress[0]!["ports"]).toEqual([{ protocol: "TCP", port }]);
      const egress = p!["spec"]["egress"] as Obj[];
      expect(egress).toHaveLength(2);
      const ext = egress.find((r) => r["to"][0]["ipBlock"])!;
      expect(ext["ports"]).toEqual([{ protocol: "TCP", port: 443 }]);
      expect(ext["to"][0]["ipBlock"]["except"].sort()).toEqual(
        ["10.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16", "169.254.0.0/16", "100.64.0.0/10"].sort(),
      );
      const dns = egress.find((r) => !r["to"][0]["ipBlock"])!;
      expect(dns["to"][0]["podSelector"]["matchLabels"]["k8s-app"]).toBe("kube-dns");
      expect((dns["ports"] as Obj[]).map((x) => x["port"])).toEqual([53, 53]);
    });
  });

  describe("orchestrator permissions", () => {
    const rbac = manifests.filter((d) => d.file.startsWith("orchestrator"));
    const role = rbac.find((d) => d.obj["kind"] === "Role")!.obj;

    it("has a ServiceAccount, a Role and a RoleBinding in centaur, and no cluster-wide roles", () => {
      expect(role["metadata"]["name"]).toBe("centaur-orchestrator");
      expect(role["metadata"]["namespace"]).toBe("centaur");
      expect(manifests.some((d) => d.obj["kind"] === "ServiceAccount" && d.obj["metadata"]["name"] === "centaur-orchestrator")).toBe(true);
      const binding = rbac.find((d) => d.obj["kind"] === "RoleBinding")!.obj;
      expect(binding["roleRef"]).toEqual({ apiGroup: "rbac.authorization.k8s.io", kind: "Role", name: "centaur-orchestrator" });
      expect(binding["subjects"]).toEqual([{ kind: "ServiceAccount", name: "centaur-orchestrator", namespace: "centaur" }]);
      for (const kind of ["ClusterRole", "ClusterRoleBinding"]) expect(manifests.filter((d) => d.obj["kind"] === kind)).toEqual([]);
      expect(kustomization.obj["resources"]).toContain("orchestrator/rbac.yaml");
    });

    it("allows exactly the needed verbs on the needed resources, with no wildcards", () => {
      const granted = (role["rules"] as Obj[]).flatMap((r) => {
        for (const field of ["apiGroups", "resources", "verbs"]) expect(r[field], field).not.toContain("*");
        expect(r["resourceNames"]).toBeUndefined();
        expect(r["nonResourceURLs"]).toBeUndefined();
        return (r["apiGroups"] as string[]).flatMap((g) =>
          (r["resources"] as string[]).flatMap((res) => (r["verbs"] as string[]).map((v) => `${g || "core"} ${res} ${v}`)),
        );
      });
      expect(granted.sort()).toEqual(
        [
          ...["create", "get", "list", "delete"].map((v) => `batch jobs ${v}`),
          ...["create", "get", "patch", "delete"].map((v) => `core configmaps ${v}`),
          ...["create", "get", "patch", "delete"].map((v) => `core secrets ${v}`),
          ...["get", "list"].map((v) => `core pods ${v}`),
        ].sort(),
      );
    });
  });

  describe("orchestrator deployment", () => {
    const clone = () => structuredClone(manifests) as Doc[];
    const dep = (ms: Doc[]) => orchestratorDeployment(ms)!;
    const policy = (ms: Doc[]) => ms.find((d) => d.obj["kind"] === "NetworkPolicy" && d.obj["metadata"]["name"] === "orchestrator")!.obj;
    const named = (ms: Doc[], n: string) => ms.find((d) => d.obj["metadata"]?.["name"] === n && podSpec(d.obj))!.obj;
    const text = (ms: Doc[]) => orchestratorProblems(ms, DOCKERFILE).join("\n");

    it("passes every rule as committed", () => {
      expect(orchestratorProblems(manifests, DOCKERFILE)).toEqual([]);
      expect(podTokenProblems(manifests)).toEqual([]);
    });

    it("lists every manifest file in the kustomization, except the job template", () => {
      const listed = (kustomization.obj["resources"] as string[]).map((r) => path.normalize(r)).sort();
      const files = manifests.map((d) => path.normalize(d.file)).filter((f) => f !== JOB_FILE);
      expect([...new Set(files)].sort()).toEqual(listed);
    });

    it("builds the image like the other images, without keys", () => {
      const other = readFileSync(path.resolve(deployDir, "..", "packages", "ai-proxy", "Dockerfile"), "utf8");
      const from = (t: string) => /^FROM .*$/m.exec(t)![0];
      expect(from(DOCKERFILE)).toBe(from(other));
      expect(DOCKERFILE).toMatch(/^USER 1000$/m);
      expect(DOCKERFILE).toMatch(/^ENTRYPOINT \["node", "\/app\/packages\/orchestrator\/dist\/cli\.js"\]$/m);
      expect(DOCKERFILE).toMatch(/^COPY prompts\/ prompts\/$/m);
      expect(DOCKERFILE).toMatch(/^COPY deploy\/agent-job\/job\.yaml deploy\/agent-job\/job\.yaml$/m);
      expect(DOCKERFILE).not.toMatch(/^ENV /m);
      expect(DOCKERFILE).not.toMatch(/^COPY .*(\.pem|\.key|secret)/im);
    });

    it.each(["centaur-agent-job", "centaur-ai-proxy", "centaur-egress-proxy"])("fails when %s may mount a token", (name) => {
      const ms = clone();
      const obj = ms.find((d) => podSpec(d.obj) && JSON.stringify(d.obj["metadata"]).includes(name))!.obj;
      podSpec(obj)!["automountServiceAccountToken"] = true;
      expect(podTokenProblems(ms).join("\n")).toContain("must set automountServiceAccountToken: false");
    });

    it("fails when a pod leaves the token default (true)", () => {
      const ms = clone();
      delete podSpec(named(ms, "centaur-ai-proxy"))!["automountServiceAccountToken"];
      expect(podTokenProblems(ms).join("\n")).toContain("must set automountServiceAccountToken: false");
    });

    it("fails when a pod projects a service account token", () => {
      const ms = clone();
      podSpec(named(ms, "centaur-egress-proxy"))!["volumes"] = [{ name: "t", projected: { sources: [{ serviceAccountToken: { path: "t" } }] } }];
      expect(podTokenProblems(ms).join("\n")).toContain("must not project a service account token");
    });

    it("fails when the orchestrator uses another service account", () => {
      const ms = clone();
      podSpec(dep(ms))!["serviceAccountName"] = "default";
      expect(podTokenProblems(ms).join("\n")).toContain("serviceAccountName must be centaur-orchestrator");
    });

    it("fails when the orchestrator has no token", () => {
      const ms = clone();
      podSpec(dep(ms))!["automountServiceAccountToken"] = false;
      expect(podTokenProblems(ms).join("\n")).toContain("automountServiceAccountToken must be true");
    });

    it("fails when a second pod uses the orchestrator's service account", () => {
      const ms = clone();
      podSpec(named(ms, "centaur-ai-proxy"))!["serviceAccountName"] = ORCH;
      expect(podTokenProblems(ms).join("\n")).toContain("must not use service account centaur-orchestrator");
    });

    it("fails when the orchestrator's policy gains an ingress rule", () => {
      const ms = clone();
      policy(ms)["spec"]["ingress"] = [{ from: [{ podSelector: {} }] }];
      expect(text(ms)).toContain("no ingress");
    });

    it("fails when another policy also selects the orchestrator", () => {
      const ms = clone();
      ms.push({ file: "x.yaml", obj: structuredClone(policy(ms)) });
      expect(text(ms)).toContain("exactly one policy");
    });

    it("fails when the API server rule is wider than one address", () => {
      const ms = clone();
      const rule = (policy(ms)["spec"]["egress"] as Obj[]).find((r) => r["to"][0]["ipBlock"]?.["cidr"].endsWith("/32"))!;
      rule["to"][0]["ipBlock"]["cidr"] = "10.0.0.0/8";
      expect(text(ms)).toContain("unexpected egress rules");
    });

    it("fails when a Secret named centaur-orchestrator is in the manifests", () => {
      const ms = clone();
      ms.push({ file: "orchestrator/secret.yaml", obj: { apiVersion: "v1", kind: "Secret", metadata: { name: ORCH } } });
      expect(text(ms)).toContain("must not be in the manifests");
    });

    it("fails when the Secret mount is writable or lacks a key", () => {
      const ms = clone();
      const spec = podSpec(dep(ms))!;
      spec["containers"][0]["volumeMounts"][0]["readOnly"] = false;
      spec["volumes"][0]["secret"]["items"].pop();
      expect(text(ms)).toContain("read-only");
      expect(text(ms)).toContain("Secret items are");
    });

    it("fails when args use a variable that env does not define", () => {
      const ms = clone();
      const c = podSpec(dep(ms))!["containers"][0];
      c["env"] = c["env"].filter((e: Obj) => e["name"] !== "CENTAUR_INTERVAL");
      expect(text(ms)).toContain("$(CENTAUR_INTERVAL)");
    });
  });

  it("contains no Secret with data", () => {
    for (const d of manifests.filter((x) => x.obj["kind"] === "Secret")) {
      expect(d.obj["data"], d.file).toBeUndefined();
      expect(d.obj["stringData"], d.file).toBeUndefined();
    }
    expect(manifests.some((d) => d.obj["kind"] === "Secret" && (d.obj["data"] || d.obj["stringData"]))).toBe(false);
  });
});
