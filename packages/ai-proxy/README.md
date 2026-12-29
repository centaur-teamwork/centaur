# @centaur/ai-proxy

Agents never hold a model key. Their requests come here. The proxy holds the key, allows only the listed models, caps each request, limits each job, keeps an hourly token budget, and forwards to an Anthropic Messages-compatible upstream (Anthropic itself, or a gateway such as OpenRouter).

- `POST /v1/messages` and `POST /v1/messages/count_tokens` (also without `/v1`, or with a repeated `/v1`). `GET /healthz` returns `ok`. Anything else is 404. Errors use Anthropic's error shape with a `[ai-proxy]` message prefix.
- The client sends its job ID (`^pi-[a-z0-9-]{1,60}$`) as its API key, in `x-api-key` or `Authorization: Bearer`. Otherwise 401. This does not yet prove who the job is.
- Checks, in order: model in `ALLOWED_MODELS` (403), `MAX_REQUESTS_PER_JOB` (429), `HOURLY_TOKEN_BUDGET` across all jobs (429), then `max_tokens` is capped and a thinking `budget_tokens` is lowered below it.
- Usage is read from JSON and SSE responses: input = `input_tokens + cache_creation_input_tokens + cache_read_input_tokens` (largest value across events wins), output = last value seen. `count_tokens` calls are not counted.
- One JSON log line per request. The upstream key is never logged. Prompts and responses are logged only with `LOG_BODIES=true`.

**Run one replica only.** Job counts and the hourly window are held in memory, so several replicas would each allow the full limits.

## Configuration

| Variable | Default | Meaning |
|---|---|---|
| `ALLOWED_MODELS` | required | Comma-separated model names clients may ask for. Startup fails when empty. |
| `MODEL_MAP` | empty | `name=upstream-name,…` maps client model names to upstream names. |
| `UPSTREAM_URL` | `https://api.anthropic.com` | Base URL; `/v1/messages` is appended. |
| `UPSTREAM_API_KEY` | empty | The model key. |
| `UPSTREAM_AUTH` | `x-api-key` | `x-api-key` or `bearer`. Startup fails on anything else. |
| `UPSTREAM_TIMEOUT_MS` | `600000` | Wait for the upstream's response headers. Failure gives 502. Does not limit the stream. |
| `UPSTREAM_IDLE_TIMEOUT_MS` | `120000` | A response stream is aborted when no chunk arrives for this long. A steady stream is never cut. |
| `MAX_REQUESTS_PER_JOB` | `500` | Requests one job may make. |
| `HOURLY_TOKEN_BUDGET` | `5000000` | Input plus output tokens per hour, all jobs. |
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
