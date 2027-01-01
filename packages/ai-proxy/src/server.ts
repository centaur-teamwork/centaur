import { createHash } from "node:crypto";
import http from "node:http";
import type { Config } from "./config.js";
import { checkJobKey, checkUsageKey, type JobKeyClaims } from "./job-key.js";
import { Limits } from "./limits.js";
import { UsageTracker } from "./usage.js";

export interface Deps {
  fetch?: typeof fetch;
  now?: () => number;
  log?: (line: string) => void;
  limits?: Limits;
}

const USAGE_ROUTE = /^(?:\/v1)*\/usage\/([^/]+)$/;
const ROUTE = /^(?:\/v1)*\/messages(\/count_tokens)?$/;

class HttpError extends Error {
  constructor(
    readonly status: number,
    readonly type: string,
    message: string,
  ) {
    super(message);
  }
}

function header(req: http.IncomingMessage, name: string): string | undefined {
  const v = req.headers[name];
  return Array.isArray(v) ? v[0] : v;
}

function keyFrom(req: http.IncomingMessage, secret: string, nowSeconds: number): JobKeyClaims | undefined {
  const bearer = header(req, "authorization")?.match(/^Bearer\s+(.+)$/i)?.[1]?.trim();
  for (const candidate of [header(req, "x-api-key")?.trim(), bearer]) {
    const claims = candidate ? checkJobKey(secret, candidate, nowSeconds) : undefined;
    if (claims) return claims;
  }
  return undefined;
}

async function readBody(req: http.IncomingMessage, max: number): Promise<Buffer> {
  const declared = Number(header(req, "content-length"));
  if (Number.isFinite(declared) && declared > max) throw new HttpError(413, "request_too_large", "request body too large");
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > max) throw new HttpError(413, "request_too_large", "request body too large");
    chunks.push(chunk as Buffer);
  }
  return Buffer.concat(chunks);
}

type Json = Record<string, unknown>;

function isObject(v: unknown): v is Json {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function stripAnthropicOnly(body: Json): void {
  if (Array.isArray(body.tools)) {
    for (const tool of body.tools) {
      if (isObject(tool)) {
        delete tool.defer_loading;
        delete tool.cache_control;
      }
    }
  }
  if (isObject(body.thinking)) delete body.thinking.block_binding;
}

export function createProxy(config: Config, deps: Deps = {}): http.Server {
  const doFetch = deps.fetch ?? fetch;
  const now = deps.now ?? Date.now;
  const writeLog = deps.log ?? ((line: string) => console.log(line));
  const limits = deps.limits ?? new Limits(now);

  const redact = (text: string): string =>
    config.upstreamApiKey ? text.split(config.upstreamApiKey).join("[redacted]") : text;

  const usd = (n: number): number => Math.round(n * 1e6) / 1e6;

  return http.createServer((req, res) => {
    const started = now();
    const url = new URL(req.url ?? "/", "http://proxy");
    const entry: Json = { job: null, model: null, upstreamModel: null, path: url.pathname, status: 0, stream: false };
    let inputTokens = 0;
    let outputTokens = 0;
    let cacheReadTokens = 0;
    let cacheWriteTokens = 0;
    let limitUsd = 0;
    let finished = false;

    /** Set once the request is forwarded: the hash of its body, to spot a repeat of a failed request. */
    let bodyHash: string | undefined;

    const finish = (status: number, extra: Json = {}): void => {
      if (finished) return;
      finished = true;
      const job = entry.job as string | null;
      const line = {
        ...entry,
        status,
        inputTokens,
        cacheReadTokens,
        cacheWriteTokens,
        outputTokens,
        turns: job ? limits.record(job)?.turns ?? 0 : 0,
        jobRequests: job ? limits.jobRequests(job) : 0,
        jobSpendUsd: job ? usd(limits.jobSpend(job)) : 0,
        jobSpendLimitUsd: limitUsd,
        hourlyTokens: limits.hourlyTokens(),
        ms: now() - started,
        ...extra,
      };
      writeLog(redact(JSON.stringify(line)));
    };

    const fail = (status: number, type: string, message: string): void => {
      if (!res.headersSent) {
        res.writeHead(status, { "content-type": "application/json" });
        res.end(JSON.stringify({ type: "error", error: { type, message: `[ai-proxy] ${message}` } }));
      } else {
        res.destroy();
      }
      finish(status, { error: message });
    };

    handle().catch((err: unknown) => {
      // A request the proxy answered itself, once it had read a valid job key, is a refused one (a 502 is a failed upstream call, not a refusal).
      if (typeof entry.job === "string" && err instanceof HttpError && err.status !== 502) limits.addRefused(entry.job);
      if (err instanceof HttpError) fail(err.status, err.type, err.message);
      else fail(500, "api_error", "internal error");
    });

    async function handle(): Promise<void> {
      if (req.method === "GET" && url.pathname === "/healthz") {
        res.writeHead(200, { "content-type": "text/plain" });
        res.end("ok");
        return;
      }
      const usageRoute = req.method === "GET" ? USAGE_ROUTE.exec(url.pathname) : null;
      if (usageRoute) {
        const bearer = header(req, "authorization")?.match(/^Bearer\s+(.+)$/i)?.[1]?.trim();
        const keyJob = bearer ? checkUsageKey(config.jobKeySecret, bearer, Math.floor(now() / 1000)) : undefined;
        if (keyJob === undefined || keyJob !== usageRoute[1]) throw new HttpError(401, "authentication_error", "a valid usage key is required");
        entry.job = null;
        const r = limits.record(keyJob);
        if (!r) throw new HttpError(404, "not_found_error", "no usage record for this job");
        const out = {
          job: keyJob,
          turns: r.turns,
          refused: r.refused,
          retried: r.retried,
          tokens: { input: r.inputTokens, cacheRead: r.cacheReadTokens, cacheWrite: r.cacheWriteTokens, output: r.outputTokens },
          spend: {
            usd: usd(r.chargedUsd + r.computedUsd),
            chargedUsd: usd(r.chargedUsd),
            computedUsd: usd(r.computedUsd),
            chargedRequests: r.chargedRequests,
            computedRequests: r.computedRequests,
          },
          limitUsd: r.limitUsd,
          firstAt: new Date(r.firstAt).toISOString(),
          lastAt: new Date(r.lastAt).toISOString(),
        };
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify(out));
        finish(200, { usageOf: keyJob });
        return;
      }
      const route = req.method === "POST" ? ROUTE.exec(url.pathname) : null;
      if (!route) throw new HttpError(404, "not_found_error", "not found");
      const countTokens = route[1] !== undefined;

      const claims = keyFrom(req, config.jobKeySecret, Math.floor(now() / 1000));
      if (!claims) throw new HttpError(401, "authentication_error", "a valid job key is required as API key");
      const job = claims.jobId;
      entry.job = job;
      limitUsd = claims.spendCents / 100;
      limits.touch(job, limitUsd, claims.expiresAt * 1000);

      const raw = await readBody(req, config.maxBodyBytes);
      let body: unknown;
      try {
        body = JSON.parse(raw.toString("utf8"));
      } catch {
        throw new HttpError(400, "invalid_request_error", "body must be JSON");
      }
      if (!isObject(body)) throw new HttpError(400, "invalid_request_error", "body must be a JSON object");

      const model = body.model;
      if (typeof model !== "string" || !config.allowedModels.has(model)) {
        entry.model = typeof model === "string" ? model : null;
        throw new HttpError(403, "permission_error", `model "${String(model)}" is not allowed`);
      }
      entry.model = model;
      const upstreamModel = config.modelMap.get(model) ?? model;
      entry.upstreamModel = upstreamModel;

      if (limits.spendReached(job, limitUsd)) {
        throw new HttpError(429, "rate_limit_error", "this job has reached its spend limit");
      }
      if (!limits.tryCountRequest(job, config.maxRequestsPerJob)) {
        throw new HttpError(429, "rate_limit_error", "this job has reached its request limit");
      }
      if (limits.budgetReached(config.hourlyTokenBudget)) {
        throw new HttpError(429, "rate_limit_error", "the hourly token budget has been reached");
      }

      body.model = upstreamModel;
      if (!countTokens) {
        const requested = typeof body.max_tokens === "number" ? body.max_tokens : 0;
        const maxTokens = requested > 0 ? Math.min(requested, config.maxTokensCap) : config.maxTokensCap;
        body.max_tokens = maxTokens;
        const thinking = body.thinking;
        if (isObject(thinking) && typeof thinking.budget_tokens === "number" && thinking.budget_tokens >= maxTokens) {
          thinking.budget_tokens = Math.max(1024, maxTokens - 1);
        }
      }
      if (config.upstreamAuth === "bearer" && !upstreamModel.startsWith("anthropic/")) stripAnthropicOnly(body);
      entry.stream = body.stream === true;

      const headers: Record<string, string> = { "content-type": "application/json" };
      if (config.upstreamAuth === "bearer") headers.authorization = `Bearer ${config.upstreamApiKey}`;
      else headers["x-api-key"] = config.upstreamApiKey;
      for (const name of ["anthropic-version", "anthropic-beta"]) {
        const v = header(req, name);
        if (v) headers[name] = v;
      }

      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(new Error("upstream timeout")), config.upstreamTimeoutMs);
      let idleTimer: NodeJS.Timeout | undefined;
      const armIdle = (): void => {
        clearTimeout(idleTimer);
        idleTimer = setTimeout(() => controller.abort(new Error("upstream idle timeout")), config.upstreamIdleTimeoutMs);
      };
      res.on("close", () => {
        if (!res.writableFinished) controller.abort(new Error("client disconnected"));
      });

      if (!countTokens) {
        // A turn: a model request sent upstream, counted before the call whatever comes of it.
        bodyHash = createHash("sha256").update(raw).digest("hex");
        limits.addTurn(job);
        limits.takeRetry(job, bodyHash);
      }
      const markFailed = (): void => {
        if (bodyHash !== undefined) limits.addFailed(job, bodyHash);
      };

      const upstreamPath = countTokens ? "/v1/messages/count_tokens" : "/v1/messages";
      const requestText = JSON.stringify(body);
      let upstream: Response;
      try {
        upstream = await doFetch(config.upstreamUrl + upstreamPath, {
          method: "POST",
          headers,
          body: requestText,
          signal: controller.signal,
        });
      } catch (err) {
        clearTimeout(timer);
        clearTimeout(idleTimer);
        if (res.destroyed) {
          finish(0, { error: "client disconnected" });
          return;
        }
        markFailed();
        throw new HttpError(502, "api_error", `upstream request failed: ${(err as Error).message}`);
      }

      // Headers have arrived: the header timeout is done, the idle timeout takes over.
      clearTimeout(timer);
      armIdle();
      const contentType = upstream.headers.get("content-type");
      const sse = (contentType ?? "").includes("text/event-stream");
      const tracker = countTokens ? undefined : new UsageTracker(sse);
      const bodyChunks: string[] = [];
      const decoder = new TextDecoder();
      res.writeHead(upstream.status, contentType ? { "content-type": contentType } : {});
      let error: string | undefined;
      try {
        if (upstream.body) {
          for await (const chunk of upstream.body) {
            armIdle();
            tracker?.push(chunk);
            if (config.logBodies) bodyChunks.push(decoder.decode(chunk, { stream: true }));
            if (!res.write(chunk) && !res.destroyed) {
              await new Promise<void>((resolve) => {
                res.once("drain", resolve);
                res.once("close", resolve);
              });
            }
            if (res.destroyed) break;
          }
        }
        res.end();
      } catch (err) {
        error = (err as Error).message;
        res.destroy();
      } finally {
        clearTimeout(timer);
        clearTimeout(idleTimer);
        if (res.destroyed && !res.writableFinished) controller.abort();
      }

      if (tracker) {
        const usage = tracker.end();
        inputTokens = usage.inputTokens;
        outputTokens = usage.outputTokens;
        cacheReadTokens = usage.cacheReadTokens;
        cacheWriteTokens = usage.cacheWriteTokens;
        const tokens = inputTokens + usage.cacheReadTokens + usage.cacheWriteTokens + outputTokens;
        limits.addTokens(tokens);
        const price = config.prices.get(model)!;
        const write1h = usage.cacheWrite1hTokens;
        const computed =
          (inputTokens * price.input +
            usage.cacheReadTokens * price.cacheRead +
            (usage.cacheWriteTokens - write1h) * price.cacheWrite +
            write1h * price.cacheWrite1h +
            outputTokens * price.output) /
          1e6;
        limits.addUsage(job, {
          inputTokens,
          cacheReadTokens: usage.cacheReadTokens,
          cacheWriteTokens: usage.cacheWriteTokens,
          outputTokens,
          chargedUsd: usage.costUsd,
          computedUsd: computed,
          hasUsage: tokens > 0 || upstream.status < 400,
        });
        // A failed request: an upstream 429 or 5xx, an error event in the stream, or a stream that broke (not a client leaving).
        if (upstream.status === 429 || upstream.status >= 500 || tracker.streamError !== undefined || (error !== undefined && error !== "client disconnected")) markFailed();
      }
      const extra: Json = {};
      if (error) extra.error = error;
      if (tracker?.streamError) extra.streamError = tracker.streamError;
      if (config.logBodies) {
        extra.requestBody = requestText;
        extra.responseBody = bodyChunks.join("");
      }
      finish(upstream.status, extra);
    }
  });
}
