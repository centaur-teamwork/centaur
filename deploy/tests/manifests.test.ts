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
    it("has no service account token and no service links", () => {
      expect(spec["automountServiceAccountToken"]).toBe(false);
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

    it.each([
      ["centaur-ai-proxy", 8080],
      ["centaur-egress-proxy", 3128],
    ])("%s accepts only agent jobs on its port, and reaches only DNS and 443 outside private ranges", (app, port) => {
      const [p] = forApp(app);
      const ingress = p!["spec"]["ingress"] as Obj[];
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

  it("contains no Secret with data", () => {
    for (const d of manifests.filter((x) => x.obj["kind"] === "Secret")) {
      expect(d.obj["data"], d.file).toBeUndefined();
      expect(d.obj["stringData"], d.file).toBeUndefined();
    }
    expect(manifests.some((d) => d.obj["kind"] === "Secret" && (d.obj["data"] || d.obj["stringData"]))).toBe(false);
  });
});
