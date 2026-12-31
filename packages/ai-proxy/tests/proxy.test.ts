import type { AddressInfo } from "node:net";
import type http from "node:http";
import { afterEach, describe, expect, test } from "vitest";
import { loadConfig, type Config } from "../src/config.js";
import { createProxy } from "../src/server.js";
import { jobKey, usageKey } from "../src/job-key.js";

const KEY = "sk-upstream-SECRET";
const SECRET = "0123456789abcdef".repeat(4);
const FAR = 2_000_000_000;
const keyFor = (job: string, cents = 100_000, exp = FAR) => jobKey(SECRET, job, cents, exp);
const JOB = keyFor("pi-job-1");
const baseEnv = {
  ALLOWED_MODELS: "claude-a,other-model",
  MODEL_PRICES: "claude-a=3/15,other-model=1/2",
  JOB_KEY_SECRET: SECRET,
  UPSTREAM_API_KEY: KEY,
};

interface Call {
  url: string;
  headers: Record<string, string>;
  body: any;
  signal: AbortSignal | undefined;
}

let servers: http.Server[] = [];
afterEach(async () => {
  for (const s of servers) {
    s.closeAllConnections();
    await new Promise((r) => s.close(r));
  }
  servers = [];
});

type Upstream = (call: Call) => Response | Promise<Response>;

async function start(env: Record<string, string> = {}, upstream?: Upstream, clock: { t: number } = { t: 0 }) {
  const calls: Call[] = [];
  const logs: string[] = [];
  const fakeFetch = (async (url: string, init: RequestInit) => {
    const call: Call = {
      url,
      headers: init.headers as Record<string, string>,
      body: JSON.parse(init.body as string),
      signal: init.signal ?? undefined,
    };
    calls.push(call);
    return (upstream ?? (() => json({ usage: { input_tokens: 1, output_tokens: 2 } })))(call);
  }) as unknown as typeof fetch;
  const config: Config = loadConfig({ ...baseEnv, ...env });
  const server = createProxy(config, { fetch: fakeFetch, now: () => clock.t, log: (l) => logs.push(l) });
  await new Promise<void>((r) => server.listen(0, r));
  servers.push(server);
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return { base, calls, logs, clock };
}

const json = (obj: unknown, status = 200) =>
  new Response(JSON.stringify(obj), { status, headers: { "content-type": "application/json" } });

const sse = (events: unknown[]) =>
  new Response(events.map((e) => `event: x\ndata: ${JSON.stringify(e)}\n\n`).join(""), {
    headers: { "content-type": "text/event-stream" },
  });

function post(base: string, path: string, body: unknown, headers: Record<string, string> = { "x-api-key": JOB }) {
  return fetch(base + path, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
}

const msg = (extra: object = {}) => ({ model: "claude-a", max_tokens: 100, messages: [], ...extra });

describe("routes", () => {
  test("healthz returns ok", async () => {
    const { base } = await start();
    const r = await fetch(base + "/healthz");
    expect(r.status).toBe(200);
    expect(await r.text()).toBe("ok");
  });

  test.each(["/v1/messages", "/messages", "/v1/v1/messages", "/v1/messages/count_tokens", "/messages/count_tokens"])(
    "accepts %s",
    async (path) => {
      const { base, calls } = await start();
      expect((await post(base, path, msg())).status).toBe(200);
      expect(calls[0]!.url).toBe(
        "https://api.anthropic.com/v1/messages" + (path.endsWith("count_tokens") ? "/count_tokens" : ""),
      );
    },
  );

  test.each([
    ["GET", "/v1/messages"],
    ["POST", "/other"],
    ["POST", "/v1/models"],
    ["GET", "/"],
    ["POST", "/healthz"],
  ])("%s %s is 404 in Anthropic's error shape", async (method, path) => {
    const { base } = await start();
    const r = await fetch(base + path, { method, ...(method === "POST" ? { body: "{}" } : {}) });
    expect(r.status).toBe(404);
    const j: any = await r.json();
    expect(j.type).toBe("error");
    expect(j.error.message).toMatch(/^\[ai-proxy\] /);
  });
});

describe("job key", () => {
  test.each([
    ["missing", {}],
    ["bare job ID", { "x-api-key": "pi-job-1" }],
    ["signed with another secret", { "x-api-key": jobKey("ab".repeat(32), "pi-job-1", 100, FAR) }],
    ["expired", { "x-api-key": keyFor("pi-job-1", 100, 0) }],
    ["tampered cents", { "x-api-key": JOB.replace(".100000.", ".900000.") }],
    ["too many dots", { "x-api-key": JOB + ".x" }],
    ["bad bearer", { authorization: "Bearer nope" }],
  ])("%s gets 401", async (_n, headers) => {
    const { base, calls } = await start();
    const r = await post(base, "/v1/messages", msg(), headers);
    expect(r.status).toBe(401);
    expect(((await r.json()) as any).error.type).toBe("authentication_error");
    expect(calls).toHaveLength(0);
  });

  test("a key expires when the clock passes its expiry", async () => {
    const clock = { t: 0 };
    const { base } = await start({}, undefined, clock);
    const headers = { "x-api-key": keyFor("pi-job-1", 100, 10) };
    expect((await post(base, "/v1/messages", msg(), headers)).status).toBe(200);
    clock.t = 10_000;
    expect((await post(base, "/v1/messages", msg(), headers)).status).toBe(401);
  });

  test("accepted in x-api-key and in Bearer", async () => {
    const { base } = await start();
    expect((await post(base, "/v1/messages", msg(), { "x-api-key": JOB })).status).toBe(200);
    expect((await post(base, "/v1/messages", msg(), { authorization: `Bearer ${JOB}` })).status).toBe(200);
    expect((await post(base, "/v1/messages", msg(), { "x-api-key": keyFor("pi-" + "a".repeat(60)) })).status).toBe(200);
  });
});

describe("limits", () => {
  test("model not allowed gets 403", async () => {
    const { base, calls } = await start();
    const r = await post(base, "/v1/messages", msg({ model: "gpt-x" }));
    expect(r.status).toBe(403);
    expect(calls).toHaveLength(0);
  });

  test("model check comes before the job limit", async () => {
    const { base } = await start({ MAX_REQUESTS_PER_JOB: "1" });
    expect((await post(base, "/v1/messages", msg())).status).toBe(200);
    expect((await post(base, "/v1/messages", msg({ model: "gpt-x" }))).status).toBe(403);
    expect((await post(base, "/v1/messages", msg())).status).toBe(429);
  });

  test("job request limit gets 429, other jobs unaffected", async () => {
    const { base, calls } = await start({ MAX_REQUESTS_PER_JOB: "2" });
    expect((await post(base, "/v1/messages", msg())).status).toBe(200);
    expect((await post(base, "/v1/messages", msg())).status).toBe(200);
    expect((await post(base, "/v1/messages", msg())).status).toBe(429);
    expect(calls).toHaveLength(2);
    expect((await post(base, "/v1/messages", msg(), { "x-api-key": keyFor("pi-other") })).status).toBe(200);
  });

  test("hourly token budget across jobs, window slides", async () => {
    const clock = { t: 0 };
    const { base } = await start(
      { HOURLY_TOKEN_BUDGET: "10" },
      () => json({ usage: { input_tokens: 6, output_tokens: 4 } }),
      clock,
    );
    expect((await post(base, "/v1/messages", msg())).status).toBe(200);
    clock.t = 3_599_000;
    const r = await post(base, "/v1/messages", msg(), { "x-api-key": keyFor("pi-two") });
    expect(r.status).toBe(429);
    expect(((await r.json()) as any).error.type).toBe("rate_limit_error");
    clock.t = 3_601_000;
    expect((await post(base, "/v1/messages", msg(), { "x-api-key": keyFor("pi-two") })).status).toBe(200);
  });

  test("max_tokens capped, and set to cap when missing or 0", async () => {
    const { base, calls } = await start({ MAX_TOKENS_CAP: "500" });
    await post(base, "/v1/messages", msg({ max_tokens: 9999 }));
    await post(base, "/v1/messages", msg({ max_tokens: 0 }));
    const { max_tokens: _m, ...noMax } = msg();
    await post(base, "/v1/messages", noMax);
    await post(base, "/v1/messages", msg({ max_tokens: 200 }));
    expect(calls.map((c) => c.body.max_tokens)).toEqual([500, 500, 500, 200]);
  });

  test("thinking budget at or above max_tokens is lowered", async () => {
    const { base, calls } = await start({ MAX_TOKENS_CAP: "4000" });
    const t = (b: number) => msg({ max_tokens: 4000, thinking: { type: "enabled", budget_tokens: b } });
    await post(base, "/v1/messages", msg({ max_tokens: 99999, thinking: { type: "enabled", budget_tokens: 8000 } }));
    await post(base, "/v1/messages", t(4000));
    await post(base, "/v1/messages", t(3999));
    await post(base, "/v1/messages", msg({ max_tokens: 500, thinking: { type: "enabled", budget_tokens: 600 } }));
    expect(calls.map((c) => c.body.thinking.budget_tokens)).toEqual([3999, 3999, 3999, 1024]);
  });

  test("body over MAX_BODY_BYTES gets 413", async () => {
    const { base, calls } = await start({ MAX_BODY_BYTES: "100" });
    const r = await post(base, "/v1/messages", msg({ pad: "x".repeat(500) }));
    expect(r.status).toBe(413);
    expect(calls).toHaveLength(0);
  });

  test("invalid JSON gets 400", async () => {
    const { base } = await start();
    expect((await post(base, "/v1/messages", "{nope")).status).toBe(400);
  });
});

describe("forwarding", () => {
  test("model mapping; response passed through with status and content type", async () => {
    const { base, calls } = await start({ MODEL_MAP: "claude-a=vendor/claude-a-1,x=y" }, () =>
      json({ error: "boom", usage: { input_tokens: 1, output_tokens: 1 } }, 418),
    );
    const r = await post(base, "/v1/messages", msg());
    expect(calls[0]!.body.model).toBe("vendor/claude-a-1");
    expect(r.status).toBe(418);
    expect(r.headers.get("content-type")).toBe("application/json");
    expect(await r.json()).toEqual({ error: "boom", usage: { input_tokens: 1, output_tokens: 1 } });
  });

  test("x-api-key upstream auth, passes anthropic headers, not the job ID", async () => {
    const { base, calls } = await start();
    await post(base, "/v1/messages", msg(), { "x-api-key": JOB, "anthropic-version": "2023-06-01", "anthropic-beta": "b1" });
    const h = calls[0]!.headers;
    expect(h["x-api-key"]).toBe(KEY);
    expect(h.authorization).toBeUndefined();
    expect(h["anthropic-version"]).toBe("2023-06-01");
    expect(h["anthropic-beta"]).toBe("b1");
  });

  test("bearer upstream auth", async () => {
    const { base, calls } = await start({ UPSTREAM_AUTH: "bearer", UPSTREAM_URL: "https://gw.example/api/" });
    await post(base, "/v1/messages", msg());
    expect(calls[0]!.headers.authorization).toBe(`Bearer ${KEY}`);
    expect(calls[0]!.headers["x-api-key"]).toBeUndefined();
    expect(calls[0]!.url).toBe("https://gw.example/api/v1/messages");
  });

  test("upstream failure gives 502", async () => {
    const { base } = await start({}, () => {
      throw new Error("connect refused");
    });
    const r = await post(base, "/v1/messages", msg());
    expect(r.status).toBe(502);
    expect(((await r.json()) as any).error.message).toMatch(/^\[ai-proxy\] /);
  });

  test("upstream timeout gives 502", async () => {
    const { base } = await start({ UPSTREAM_TIMEOUT_MS: "30" }, (c) =>
      new Promise<Response>((_res, rej) => c.signal!.addEventListener("abort", () => rej(new Error("aborted")))),
    );
    expect((await post(base, "/v1/messages", msg())).status).toBe(502);
  });

  test("client disconnect aborts the upstream request", async () => {
    let upstreamSignal: AbortSignal | undefined;
    const { base } = await start({}, (c) => {
      upstreamSignal = c.signal;
      const stream = new ReadableStream({
        start(ctl) {
          ctl.enqueue(new TextEncoder().encode('data: {"type":"message_start"}\n\n'));
        },
      });
      return new Response(stream, { headers: { "content-type": "text/event-stream" } });
    });
    const ac = new AbortController();
    const r = await fetch(base + "/v1/messages", {
      method: "POST",
      headers: { "x-api-key": JOB },
      body: JSON.stringify(msg({ stream: true })),
      signal: ac.signal,
    });
    await r.body!.getReader().read();
    ac.abort();
    await expect.poll(() => upstreamSignal?.aborted, { timeout: 2000 }).toBe(true);
  });
});

describe("timeouts, disconnects and stream errors", () => {
  const enc = new TextEncoder();
  const streamResponse = (start: (ctl: ReadableStreamDefaultController<Uint8Array>) => void, signal?: AbortSignal) =>
    new Response(
      new ReadableStream({
        start(ctl) {
          signal?.addEventListener("abort", () => ctl.error(signal.reason));
          start(ctl);
        },
      }),
      { headers: { "content-type": "text/event-stream" } },
    );
  const ev = (e: unknown) => enc.encode(`data: ${JSON.stringify(e)}\n\n`);

  test("header timeout does not cut a stream that outlasts it", async () => {
    const { base, logs } = await start({ UPSTREAM_TIMEOUT_MS: "50", UPSTREAM_IDLE_TIMEOUT_MS: "1000" }, (c) =>
      streamResponse((ctl) => {
        ctl.enqueue(ev({ type: "message_start", message: { usage: { input_tokens: 3 } } }));
        let n = 0;
        const t = setInterval(() => {
          ctl.enqueue(ev({ type: "message_delta", usage: { output_tokens: ++n } }));
          if (n === 6) {
            clearInterval(t);
            ctl.close();
          }
        }, 20);
      }, c.signal),
    );
    const r = await post(base, "/v1/messages", msg({ stream: true }));
    expect(r.status).toBe(200);
    await r.text();
    await expect.poll(() => logs.length).toBe(1);
    expect(JSON.parse(logs[0]!)).toMatchObject({ status: 200, outputTokens: 6, inputTokens: 3 });
    expect(JSON.parse(logs[0]!).error).toBeUndefined();
  });

  test("idle timeout aborts a stream that goes quiet, and the request is logged", async () => {
    const { base, logs } = await start({ UPSTREAM_IDLE_TIMEOUT_MS: "60" }, (c) =>
      streamResponse((ctl) => ctl.enqueue(ev({ type: "message_start", message: { usage: { input_tokens: 4 } } })), c.signal),
    );
    const r = await post(base, "/v1/messages", msg({ stream: true }));
    await r.text().catch(() => undefined);
    await expect.poll(() => logs.length).toBe(1);
    expect(JSON.parse(logs[0]!)).toMatchObject({ inputTokens: 4, error: expect.stringContaining("idle") });
  });

  test("a client that disconnects mid-stream is still logged and counted, even if upstream ignores the abort", async () => {
    const { base, logs } = await start({}, () =>
      streamResponse((ctl) => {
        ctl.enqueue(ev({ type: "message_start", message: { usage: { input_tokens: 5 } } }));
        const big = enc.encode("data: {}\n\n");
        let n = 0;
        const t = setInterval(() => {
          try {
            ctl.enqueue(big);
          } catch {
            clearInterval(t);
          }
          if (++n > 40) {
            clearInterval(t);
            try {
              ctl.close();
            } catch {}
          }
        }, 50);
      }),
    );
    const ac = new AbortController();
    const r = await fetch(base + "/v1/messages", {
      method: "POST",
      headers: { "x-api-key": JOB },
      body: JSON.stringify(msg({ stream: true })),
      signal: ac.signal,
    });
    await r.body!.getReader().read();
    ac.abort();
    await expect.poll(() => logs.length, { timeout: 3000 }).toBe(1);
    expect(JSON.parse(logs[0]!).inputTokens).toBe(5);
  });

  test("an SSE error event is logged as streamError", async () => {
    const { base, logs } = await start({}, () =>
      sse([
        { type: "message_start", message: { usage: { input_tokens: 2 } } },
        { type: "error", error: { type: "overloaded_error", message: "Overloaded" } },
      ]),
    );
    await (await post(base, "/v1/messages", msg({ stream: true }))).text();
    await expect.poll(() => logs.length).toBe(1);
    expect(JSON.parse(logs[0]!)).toMatchObject({ status: 200, outputTokens: 0, streamError: "overloaded_error: Overloaded" });
  });

  test("no streamError on a normal stream", async () => {
    const { base, logs } = await start({}, () => sse([{ type: "message_delta", usage: { output_tokens: 1 } }]));
    await (await post(base, "/v1/messages", msg({ stream: true }))).text();
    await expect.poll(() => logs.length).toBe(1);
    expect(JSON.parse(logs[0]!).streamError).toBeUndefined();
  });
});

describe("other vendors through a gateway", () => {
  const rich = () =>
    msg({
      tools: [{ name: "t", defer_loading: true, cache_control: { type: "ephemeral" }, input_schema: {} }],
      thinking: { type: "enabled", budget_tokens: 1024, block_binding: "x" },
    });

  test("fields are removed for non-anthropic/ models on a bearer upstream", async () => {
    const { base, calls } = await start({ UPSTREAM_AUTH: "bearer", MODEL_MAP: "other-model=google/gemini" });
    await post(base, "/v1/messages", { ...rich(), model: "other-model" });
    const b = calls[0]!.body;
    expect(b.tools[0]).toEqual({ name: "t", input_schema: {} });
    expect(b.thinking).toEqual({ type: "enabled", budget_tokens: 1024 });
  });

  test("anthropic/ models keep them", async () => {
    const { base, calls } = await start({ UPSTREAM_AUTH: "bearer", MODEL_MAP: "claude-a=anthropic/claude-a" });
    await post(base, "/v1/messages", rich());
    expect(calls[0]!.body.tools[0].defer_loading).toBe(true);
    expect(calls[0]!.body.tools[0].cache_control).toEqual({ type: "ephemeral" });
    expect(calls[0]!.body.thinking.block_binding).toBe("x");
  });

  test("x-api-key upstream keeps them", async () => {
    const { base, calls } = await start();
    await post(base, "/v1/messages", rich());
    expect(calls[0]!.body.tools[0].defer_loading).toBe(true);
  });
});

describe("usage", () => {
  const lastLog = (logs: string[]) => JSON.parse(logs[logs.length - 1]!);
  const settle = async (logs: string[], n: number) => expect.poll(() => logs.length).toBe(n);

  test("JSON response keeps input, cache creation and cache read apart", async () => {
    const { base, logs } = await start({}, () =>
      json({ usage: { input_tokens: 10, cache_creation_input_tokens: 5, cache_read_input_tokens: 20, output_tokens: 7 } }),
    );
    await (await post(base, "/v1/messages", msg())).text();
    await settle(logs, 1);
    expect(lastLog(logs)).toMatchObject({ inputTokens: 10, cacheReadTokens: 20, cacheWriteTokens: 5, outputTokens: 7, hourlyTokens: 42, jobRequests: 1 });
  });

  test("SSE: input from message_start, output from last event", async () => {
    const { base, logs } = await start({}, () =>
      sse([
        { type: "message_start", message: { usage: { input_tokens: 100, output_tokens: 1 } } },
        { type: "message_delta", usage: { output_tokens: 15 } },
        { type: "message_delta", usage: { output_tokens: 40 } },
      ]),
    );
    const r = await post(base, "/v1/messages", msg({ stream: true }));
    expect(r.headers.get("content-type")).toBe("text/event-stream");
    await r.text();
    await settle(logs, 1);
    expect(lastLog(logs)).toMatchObject({ inputTokens: 100, outputTokens: 40, stream: true });
  });

  test("SSE: input tokens only in message_delta are counted (#14)", async () => {
    const { base, logs } = await start({ HOURLY_TOKEN_BUDGET: "1000" }, () =>
      sse([
        { type: "message_start", message: { usage: { input_tokens: 0, output_tokens: 0 } } },
        { type: "message_delta", usage: { input_tokens: 300, cache_read_input_tokens: 200, output_tokens: 50 } },
      ]),
    );
    await (await post(base, "/v1/messages", msg({ stream: true }))).text();
    await settle(logs, 1);
    expect(lastLog(logs)).toMatchObject({ inputTokens: 300, cacheReadTokens: 200, outputTokens: 50, hourlyTokens: 550 });
  });

  test("SSE events split across chunks are parsed", async () => {
    const text = `data: ${JSON.stringify({ message: { usage: { input_tokens: 9 } } })}\n\ndata: ${JSON.stringify({ usage: { output_tokens: 3 } })}\n\n`;
    const enc = new TextEncoder().encode(text);
    const { base, logs } = await start({}, () => {
      const stream = new ReadableStream({
        start(c) {
          for (let i = 0; i < enc.length; i += 7) c.enqueue(enc.slice(i, i + 7));
          c.close();
        },
      });
      return new Response(stream, { headers: { "content-type": "text/event-stream" } });
    });
    await (await post(base, "/v1/messages", msg({ stream: true }))).text();
    await settle(logs, 1);
    expect(lastLog(logs)).toMatchObject({ inputTokens: 9, outputTokens: 3 });
  });

  test("count_tokens calls don't count", async () => {
    const { base, logs } = await start({}, () => json({ input_tokens: 999, usage: { input_tokens: 999 } }));
    await (await post(base, "/v1/messages/count_tokens", msg())).text();
    await settle(logs, 1);
    expect(lastLog(logs)).toMatchObject({ inputTokens: 0, outputTokens: 0, hourlyTokens: 0 });
  });
});

describe("logging", () => {
  test("one JSON line per request with the required fields", async () => {
    const { base, logs } = await start({ MODEL_MAP: "claude-a=up-a" });
    await (await post(base, "/v1/messages", msg())).text();
    await expect.poll(() => logs.length).toBe(1);
    const l = JSON.parse(logs[0]!);
    expect(Object.keys(l)).toEqual(
      expect.arrayContaining([
        "job", "model", "upstreamModel", "path", "status", "stream", "inputTokens", "outputTokens", "jobRequests", "jobSpendUsd", "jobSpendLimitUsd", "hourlyTokens", "ms",
      ]),
    );
    expect(l).toMatchObject({ job: "pi-job-1", model: "claude-a", upstreamModel: "up-a", path: "/v1/messages", status: 200 });
    expect(l.requestBody).toBeUndefined();
  });

  test.each(["false", "true"])("upstream key never logged (LOG_BODIES=%s), even if echoed", async (lb) => {
    const { base, logs } = await start({ LOG_BODIES: lb }, () => json({ echo: KEY, usage: { input_tokens: 1 } }));
    await (await post(base, "/v1/messages", msg({ messages: [{ role: "user", content: "hi " + KEY }] }))).text();
    await post(base, "/v1/messages", msg({ model: "bad" }));
    await expect.poll(() => logs.length).toBe(2);
    expect(logs.join("\n")).not.toContain(KEY);
    if (lb === "true") expect(JSON.parse(logs[0]!).requestBody).toContain("hi");
    else expect(JSON.parse(logs[0]!).requestBody).toBeUndefined();
  });
});

describe("spend limit", () => {
  const one = { "x-api-key": keyFor("pi-spend", 1) }; // 1 cent
  const big = () => json({ usage: { input_tokens: 1000, output_tokens: 500 } }); // 0.003 + 0.0075 = 1.05 cents

  test("the request that passes the limit finishes; the next gets 429 with the message", async () => {
    const { base, calls } = await start({}, big);
    const r1 = await post(base, "/v1/messages", msg(), one);
    expect(r1.status).toBe(200);
    await r1.text();
    const r2 = await post(base, "/v1/messages", msg(), one);
    expect(r2.status).toBe(429);
    const j: any = await r2.json();
    expect(j.error.type).toBe("rate_limit_error");
    expect(j.error.message).toBe("[ai-proxy] this job has reached its spend limit");
    expect(calls).toHaveLength(1);
    // another job is unaffected
    expect((await post(base, "/v1/messages", msg(), { "x-api-key": keyFor("pi-else", 1) })).status).toBe(200);
  });

  test("below the limit, requests continue", async () => {
    const { base } = await start({}, () => json({ usage: { input_tokens: 100, output_tokens: 0 } }));
    for (let i = 0; i < 3; i++) expect((await post(base, "/v1/messages", msg(), one)).status).toBe(200);
  });

  test("a request already running is not cut off", async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let n = 0;
    const { base } = await start({}, async () => {
      if (n++ === 0) await gate;
      return big();
    });
    const first = post(base, "/v1/messages", msg(), one);
    await expect.poll(() => n).toBe(1);
    expect((await post(base, "/v1/messages", msg(), one)).status).toBe(200); // spends past the limit
    release();
    const r = await first;
    expect(r.status).toBe(200);
    expect(((await r.json()) as any).usage.output_tokens).toBe(500);
    expect((await post(base, "/v1/messages", msg(), one)).status).toBe(429);
  });

  test("prices apply per model; count_tokens is free; cache tokens have their own rates", async () => {
    const { base, logs } = await start({}, () =>
      json({ usage: { input_tokens: 1_000_000, cache_read_input_tokens: 1_000_000, cache_creation_input_tokens: 1_000_000, output_tokens: 1_000_000 } }),
    );
    await (await post(base, "/v1/messages", msg({ model: "other-model" }))).text();
    await (await post(base, "/v1/messages/count_tokens", msg())).text();
    await expect.poll(() => logs.length).toBe(2);
    expect(JSON.parse(logs[0]!)).toMatchObject({ jobSpendUsd: 4.35 }); // 1 + 0.1 + 1.25 + 2 (default cache rates)
    expect(JSON.parse(logs[1]!)).toMatchObject({ jobSpendUsd: 4.35 });
  });

  test("the log has the job's spend so far and its limit in dollars, and no key or secret", async () => {
    const { base, logs } = await start({}, big);
    await (await post(base, "/v1/messages", msg(), one)).text();
    await post(base, "/v1/messages", msg(), one);
    await post(base, "/v1/messages", msg(), { "x-api-key": "pi-spend" });
    await expect.poll(() => logs.length).toBe(3);
    expect(JSON.parse(logs[0]!)).toMatchObject({ job: "pi-spend", jobSpendUsd: 0.0105, jobSpendLimitUsd: 0.01 });
    expect(JSON.parse(logs[1]!)).toMatchObject({ job: "pi-spend", status: 429, jobSpendUsd: 0.0105, jobSpendLimitUsd: 0.01 });
    expect(JSON.parse(logs[2]!)).toMatchObject({ job: null, status: 401 });
    const all = logs.join("\n");
    expect(all).not.toContain(SECRET);
    expect(all).not.toContain(one["x-api-key"]);
  });
});

describe("per-job usage record (GET /usage/<job>)", () => {
  const JOBID = "pi-job-1";
  const read = async (base: string, job = JOBID, key = usageKey(SECRET, job, FAR)) => {
    const r = await fetch(`${base}/usage/${job}`, { headers: { authorization: `Bearer ${key}` } });
    return { status: r.status, body: r.status === 200 ? ((await r.json()) as any) : await r.text() };
  };
  const run = async (base: string, body: object = msg(), headers?: Record<string, string>) => (await post(base, "/v1/messages", body, headers)).text();
  const cacheUsage = { input_tokens: 1_000_000, cache_read_input_tokens: 2_000_000, cache_creation_input_tokens: 1_000_000, output_tokens: 1_000_000 };

  test("AC-3: a charged cost is used as is and differs from the computed figure", async () => {
    const { base } = await start({}, () => json({ usage: { ...cacheUsage, cost: 0.5 } }));
    await run(base);
    const { body } = await read(base);
    expect(body.spend).toEqual({ usd: 0.5, chargedUsd: 0.5, computedUsd: 0, chargedRequests: 1, computedRequests: 0 });
    expect(body.tokens).toEqual({ input: 1_000_000, cacheRead: 2_000_000, cacheWrite: 1_000_000, output: 1_000_000 });
  });

  test("AC-3: a streamed response reports its cost in the final message_delta", async () => {
    const { base } = await start({}, () =>
      sse([
        { type: "message_start", message: { usage: { input_tokens: 10, output_tokens: 1 } } },
        { type: "message_delta", usage: { output_tokens: 20, cost: 0.0042 } },
      ]),
    );
    await run(base, msg({ stream: true }));
    const { body } = await read(base);
    expect(body.spend).toMatchObject({ usd: 0.0042, chargedRequests: 1, computedRequests: 0 });
  });

  test("AC-4: without a cost the figure is computed with cache read and write at their own rates", async () => {
    const { base } = await start({ MODEL_PRICES: "claude-a=3/15,other-model=1/2" }, () => json({ usage: cacheUsage }));
    await run(base);
    // 3 + 2 * 0.3 + 3.75 + 15
    expect((await read(base)).body.spend).toMatchObject({ usd: 22.35, chargedUsd: 0, computedUsd: 22.35, computedRequests: 1 });
  });

  test("AC-4: explicit cache rates, and 1-hour writes at twice the input rate", async () => {
    const { base } = await start({ MODEL_PRICES: "claude-a=3/15/0.5/4,other-model=1/2" }, () =>
      json({ usage: { input_tokens: 0, cache_read_input_tokens: 1_000_000, cache_creation_input_tokens: 2_000_000, cache_creation: { ephemeral_5m_input_tokens: 1_000_000, ephemeral_1h_input_tokens: 1_000_000 }, output_tokens: 0 } }),
    );
    await run(base);
    expect((await read(base)).body.spend.usd).toBe(10.5); // 0.5 + 1 * 4 + 1 * 6 (1-hour write: 2 * 3)
  });

  test("AC-7: mixed responses have one total and both counts", async () => {
    let n = 0;
    const { base } = await start({}, () => json({ usage: n++ === 0 ? { input_tokens: 1_000_000, cost: 1 } : { input_tokens: 1_000_000, output_tokens: 0 } }));
    await run(base);
    await run(base);
    expect((await read(base)).body.spend).toEqual({ usd: 4, chargedUsd: 1, computedUsd: 3, chargedRequests: 1, computedRequests: 1 });
  });

  test("an upstream error with no usage counts as neither charged nor computed", async () => {
    const { base } = await start({}, () => json({ type: "error" }, 529));
    await run(base);
    expect((await read(base)).body.spend).toMatchObject({ usd: 0, chargedRequests: 0, computedRequests: 0 });
  });

  test("AC-6: a charged response that reaches the limit stops the next request; the usage figure is the one checked", async () => {
    const { base, calls } = await start({}, () => json({ usage: { input_tokens: 1, cost: 0.02 } }));
    const one = { "x-api-key": keyFor(JOBID, 1) };
    await run(base, msg(), one);
    expect((await post(base, "/v1/messages", msg(), one)).status).toBe(429);
    expect(calls).toHaveLength(1);
    const { body } = await read(base);
    expect(body.spend.usd).toBe(0.02);
    expect(body.limitUsd).toBe(0.01);
  });

  test("AC-6: an upstream that never reports a cost is still limited", async () => {
    const { base } = await start({}, () => json({ usage: { input_tokens: 1000, output_tokens: 500 } }));
    const one = { "x-api-key": keyFor(JOBID, 1) };
    await run(base, msg(), one);
    expect((await post(base, "/v1/messages", msg(), one)).status).toBe(429);
  });

  test("AC-8: count_tokens and refused requests are not turns; AC-9: they are counted as refused", async () => {
    const { base } = await start({ MAX_REQUESTS_PER_JOB: "3" });
    await run(base); // turn 1
    await post(base, "/v1/messages/count_tokens", msg()); // request 2, not a turn
    await post(base, "/v1/messages", msg({ model: "nope" })); // 403
    await post(base, "/v1/messages", "not json"); // 400
    await post(base, "/v1/messages", msg()); // request 3: forwarded, turn 2
    await post(base, "/v1/messages", msg()); // 429 request limit
    await post(base, "/v1/messages", msg(), { "x-api-key": "bad" }); // 401: no job to count against
    const { body } = await read(base);
    expect(body).toMatchObject({ turns: 2, refused: 3, retried: 0 });
  });

  test("AC-9: a 413 is refused", async () => {
    const { base } = await start({ MAX_BODY_BYTES: "50" });
    await post(base, "/v1/messages", msg({ messages: [{ role: "user", content: "x".repeat(200) }] }));
    expect((await read(base)).body).toMatchObject({ turns: 0, refused: 1 });
  });

  test("AC-9: the same body after a 529 is a retry (and a turn); a different body is not", async () => {
    let n = 0;
    const { base } = await start({}, () => (n++ === 0 ? json({ type: "error" }, 529) : json({ usage: { input_tokens: 1 } })));
    await run(base, msg({ max_tokens: 10 }));
    await run(base, msg({ max_tokens: 11 }));
    expect((await read(base)).body).toMatchObject({ turns: 2, retried: 0 });
    await run(base, msg({ max_tokens: 10 }));
    expect((await read(base)).body).toMatchObject({ turns: 3, retried: 1 });
    await run(base, msg({ max_tokens: 10 })); // the failure was used up: a repeat after success is a new request
    expect((await read(base)).body).toMatchObject({ turns: 4, retried: 1 });
  });

  test("AC-9: a repeat after an upstream failure (502) and after an SSE error event is a retry", async () => {
    let n = 0;
    const { base } = await start({}, () => {
      n++;
      if (n === 1) throw new Error("connection refused");
      if (n === 3) return sse([{ type: "error", error: { type: "overloaded_error", message: "x" } }]);
      return json({ usage: { input_tokens: 1 } });
    });
    await run(base, msg({ max_tokens: 5 })); // 502
    await run(base, msg({ max_tokens: 5 })); // retry, succeeds
    await run(base, msg({ max_tokens: 6, stream: true })); // SSE error
    await run(base, msg({ max_tokens: 6, stream: true })); // retry
    expect((await read(base)).body).toMatchObject({ turns: 4, retried: 2, refused: 0 });
  });

  test("AC-9: a repeat after a client disconnect is not a retry", async () => {
    const { base, logs } = await start({}, (call) =>
      new Response(new ReadableStream({ start(ctl) { call.signal?.addEventListener("abort", () => ctl.error(call.signal!.reason)); } }), { headers: { "content-type": "text/event-stream" } }),
    );
    const ac = new AbortController();
    const p = fetch(base + "/v1/messages", { method: "POST", headers: { "x-api-key": JOB }, body: JSON.stringify(msg({ stream: true })), signal: ac.signal }).catch(() => undefined);
    await new Promise((r) => setTimeout(r, 50));
    ac.abort();
    await p;
    await expect.poll(() => logs.length).toBe(1);
    const again = fetch(base + "/v1/messages", { method: "POST", headers: { "x-api-key": JOB }, body: JSON.stringify(msg({ stream: true })), signal: AbortSignal.timeout(100) }).catch(() => undefined);
    await again;
    expect((await read(base)).body).toMatchObject({ turns: 2, retried: 0 });
  });

  test("AC-13: a stream that errors mid-way still adds the usage seen so far and is one turn", async () => {
    const { base } = await start({}, () =>
      new Response(
        new ReadableStream({
          start(ctl) {
            ctl.enqueue(new TextEncoder().encode(`data: ${JSON.stringify({ type: "message_start", message: { usage: { input_tokens: 1_000_000, cache_read_input_tokens: 1_000_000 } } })}\n\n`));
            setTimeout(() => ctl.error(new Error("boom")), 30);
          },
        }),
        { headers: { "content-type": "text/event-stream" } },
      ),
    );
    await post(base, "/v1/messages", msg({ stream: true })).then((r) => r.text()).catch(() => undefined);
    await expect.poll(async () => (await read(base)).body.tokens.input).toBe(1_000_000);
    expect((await read(base)).body).toMatchObject({ turns: 1, tokens: { input: 1_000_000, cacheRead: 1_000_000 }, spend: { usd: 3.3 } });
  });

  test("AC-13: a client that disconnects mid-stream adds the usage seen so far", async () => {
    const { base, logs } = await start({}, (call) =>
      new Response(
        new ReadableStream({
          start(ctl) {
            call.signal?.addEventListener("abort", () => ctl.error(call.signal!.reason));
            ctl.enqueue(new TextEncoder().encode(`data: ${JSON.stringify({ type: "message_start", message: { usage: { input_tokens: 1_000_000 } } })}\n\n`));
          },
        }),
        { headers: { "content-type": "text/event-stream" } },
      ),
    );
    const ac = new AbortController();
    const r = await fetch(base + "/v1/messages", { method: "POST", headers: { "x-api-key": JOB }, body: JSON.stringify(msg({ stream: true })), signal: ac.signal });
    await r.body!.getReader().read();
    ac.abort();
    await expect.poll(() => logs.length).toBe(1);
    expect((await read(base)).body).toMatchObject({ turns: 1, spend: { usd: 3 } });
  });

  test("the usage figures use the same total as the log and the limit", async () => {
    const { base, logs } = await start({}, () => json({ usage: { input_tokens: 1000, cost: 0.004 } }));
    await run(base);
    await expect.poll(() => logs.length).toBe(1);
    expect(JSON.parse(logs[0]!)).toMatchObject({ jobSpendUsd: 0.004, turns: 1 });
  });

  test("timestamps are ISO; unknown job is 404; missing, wrong, expired or job keys are 401", async () => {
    const clock = { t: 5_000 };
    const { base } = await start({}, undefined, clock);
    await run(base);
    clock.t = 9_000;
    await run(base);
    const { body } = await read(base);
    expect(body).toMatchObject({ firstAt: "1970-01-01T00:00:05.000Z", lastAt: "1970-01-01T00:00:09.000Z" });
    expect((await read(base, "pi-other")).status).toBe(404);
    expect((await fetch(`${base}/usage/${JOBID}`)).status).toBe(401);
    expect((await read(base, JOBID, usageKey(SECRET, "pi-other", FAR))).status).toBe(401); // another job's key
    expect((await read(base, JOBID, usageKey(SECRET, JOBID, 5))).status).toBe(401); // expired
    expect((await read(base, JOBID, JOB)).status).toBe(401); // a job key is not a usage key
    expect((await fetch(`${base}/v1/usage/${JOBID}`, { headers: { authorization: `Bearer ${usageKey(SECRET, JOBID, FAR)}` } })).status).toBe(200);
  });

  test("a usage key is not a valid job key", async () => {
    const { base } = await start();
    const r = await post(base, "/v1/messages", msg(), { "x-api-key": usageKey(SECRET, JOBID, FAR) });
    expect(r.status).toBe(401);
  });

  test("a record is dropped 24 hours after its key expires, and not before", async () => {
    const clock = { t: 0 };
    const { base } = await start({}, undefined, clock);
    await run(base, msg(), { "x-api-key": keyFor(JOBID, 100_000, 1_000) }); // expires at t = 1000 s
    clock.t = 1_000_000 + 24 * 3_600_000 - 1;
    expect((await read(base, JOBID, usageKey(SECRET, JOBID, FAR))).status).toBe(200);
    clock.t += 2;
    expect((await read(base, JOBID, usageKey(SECRET, JOBID, FAR))).status).toBe(404);
  });
});
