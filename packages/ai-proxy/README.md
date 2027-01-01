# @centaur/ai-proxy

Agents never hold a model key. Their requests come here. The proxy holds the key, allows only the listed models, caps each request, limits each job's requests and spend, keeps an hourly token budget, and forwards to an Anthropic Messages-compatible upstream (Anthropic itself, or a gateway such as OpenRouter).

- `POST /v1/messages` and `POST /v1/messages/count_tokens` (also without `/v1`, or with a repeated `/v1`). `GET /healthz` returns `ok`. Anything else is 404. Errors use Anthropic's error shape with a `[ai-proxy]` message prefix.
- The client sends a signed job key as its API key, in `x-api-key` or `Authorization: Bearer`. The format is `cj1.<job id>.<spend limit in cents>.<expiry, Unix seconds>.<signature>`. The job ID matches `^pi-[a-z0-9-]{1,60}$`, the limit is a whole number of cents (1 or more), and the signature is the first 32 hex characters of HMAC-SHA256 over `cj1.<job id>.<cents>.<expiry>`, keyed with the bytes of `JOB_KEY_SECRET`. A wrong format, a wrong signature (compared in constant time) or an expired key gets 401. The old bare job ID is not accepted. Everything the proxy needs is in the key; there is no database.
- `jobKey(secret, jobId, spendCents, expiresAt)` and `checkJobKey(secret, key, now)` are exported for the orchestrator. `secret` is the `JOB_KEY_SECRET` text; `expiresAt` and `now` are Unix seconds. `checkJobKey` returns the job ID, limit and expiry, or `undefined`.
- Checks, in order: key (401), model in `ALLOWED_MODELS` (403), the job's spend limit (429, `this job has reached its spend limit`), `MAX_REQUESTS_PER_JOB` (429), `HOURLY_TOKEN_BUDGET` across all jobs (429), then `max_tokens` is capped and a thinking `budget_tokens` is lowered below it.
- Usage is read from JSON and SSE responses, in four parts: `input_tokens`, `cache_read_input_tokens`, `cache_creation_input_tokens` (each: largest value across events wins) and output (last value seen). `usage.cost` (US dollars, as OpenRouter reports what it charged; last valid value, 0 or more) is read too. When the response has `usage.cache_creation` with a 1-hour part, that part is priced as a 1-hour write. `count_tokens` calls carry no usage. A response that is cut off (client leaves, stream error, timeout) still adds the usage seen so far.
- Spend: after each finished request the proxy adds to the job's spend either the upstream's `usage.cost` (**charged**) or, when the response has none, `(input × input price + cache read × cache read price + cache write × cache write price + output × output price) / 1,000,000` (**computed**), with `MODEL_PRICES` for the model the client asked for. A request that failed upstream with no usage counts as neither. The job's spend is the sum, and it is the one figure the limit checks and `/usage` reports. Once spend reaches the key's limit, further requests get 429. The request that crosses the limit finishes, and requests already running are never cut off, and spend is added only when a response ends, so parallel requests can take a job past its limit by what they cost.
- Usage record, kept per job in memory from its first request: **turns** (messages requests sent upstream, counted before the call, so failed ones count; not `count_tokens`, not refused ones), **refused** (requests the proxy answered itself after reading a valid job key: 400, 403, 413, 429; a 401 has no job; a 502 for a failed upstream call is a failed turn, not a refusal), **retried** (a forwarded request whose raw body hash equals that of one of the job's last 8 failed requests: upstream 429 or 5xx, an upstream timeout or failed call, an SSE `error` event; a client leaving is not a failure; the failure is used up by the retry). A retry whose body changed, or one the agent makes before the first failure reaches the proxy, is not seen. A record is dropped 24 hours after its job key expires.
- `GET /usage/<job id>` (also under `/v1`) returns the record as JSON: `turns`, `refused`, `retried`, `tokens` (`input`, `cacheRead`, `cacheWrite`, `output`), `spend` (`usd`, `chargedUsd`, `computedUsd`, `chargedRequests`, `computedRequests`), `limitUsd`, `firstAt`, `lastAt`. It needs `Authorization: Bearer <usage key>`: `cu1.<job id>.<expiry, Unix seconds>.<signature>`, signed like a job key with the same secret and a different prefix, so neither kind is valid as the other, and for that job only (401 otherwise; 404 when there is no record, for example after a restart). `usageKey(secret, jobId, expiresAt)` and `checkUsageKey(secret, key, now)` are exported. Jobs never hold the secret, so a job can't read a record.
- One JSON log line per request, with the job ID (never the key), `jobSpendUsd` and `jobSpendLimitUsd` in US dollars. The upstream key is never logged. Prompts and responses are logged only with `LOG_BODIES=true`.

**Run one replica only.** Job counts, job spend, usage records and the hourly window are held in memory (a restart loses them), so several replicas would each allow the full limits.

## Configuration

| Variable | Default | Meaning |
|---|---|---|
| `ALLOWED_MODELS` | required | Comma-separated model names clients may ask for. Startup fails when empty. |
| `MODEL_PRICES` | required | `name=input/output,…` or `name=input/output/cacheRead/cacheWrite,…`: US dollars per million tokens for each allowed model, e.g. `claude-sonnet-5-5=2/10`. With two numbers, cache reads cost 0.1 × and cache writes 1.25 × the input price (Anthropic's ratios); 1-hour cache writes are always 2 × input. Three numbers, or any other shape, fail at startup. Startup fails when an allowed model has no price. Used for spend only when the upstream reports no cost. |
| `JOB_KEY_SECRET` | required | The signing secret: at least 32 bytes, written as **hex** (64 or more characters of `0-9a-f`) or **base64**. A value of only hex digits is read as hex. Startup fails when missing, too short or neither form. Never logged. Make one with `openssl rand -hex 32`. |
| `MODEL_MAP` | empty | `name=upstream-name,…` maps client model names to upstream names. |
| `UPSTREAM_URL` | `https://api.anthropic.com` | Base URL; `/v1/messages` is appended. |
| `UPSTREAM_API_KEY` | empty | The model key. |
| `UPSTREAM_AUTH` | `x-api-key` | `x-api-key` or `bearer`. Startup fails on anything else. |
| `UPSTREAM_TIMEOUT_MS` | `600000` | Wait for the upstream's response headers. Failure gives 502. Does not limit the stream. |
| `UPSTREAM_IDLE_TIMEOUT_MS` | `120000` | A response stream is aborted when no chunk arrives for this long. A steady stream is never cut. |
| `MAX_REQUESTS_PER_JOB` | `500` | Requests one job may make. A safety net next to the spend limit. |
| `HOURLY_TOKEN_BUDGET` | `5000000` | Input plus output tokens per hour, all jobs. A safety net. |
| `MAX_TOKENS_CAP` | `32000` | Upper bound for `max_tokens`; used when it is missing or 0. |
| `MAX_BODY_BYTES` | `10485760` | Larger bodies get 413. |
| `PORT` | `8080` | Listen port. |
| `LOG_BODIES` | `false` | `true` logs request and response bodies. |


The two timeouts, `MAX_REQUESTS_PER_JOB`, `HOURLY_TOKEN_BUDGET`, `MAX_TOKENS_CAP` and `MAX_BODY_BYTES` must be whole numbers of 1 or more; otherwise startup fails.

With `UPSTREAM_AUTH=bearer` and an upstream model not starting with `anthropic/`, the Anthropic-only fields `tools[].defer_loading`, `tools[].cache_control` and `thinking.block_binding` are removed before forwarding.

## Develop

```sh
npm run build -w @centaur/ai-proxy   # dist/main.js
node packages/ai-proxy/dist/main.js
```
