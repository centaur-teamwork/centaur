export interface Usage {
  inputTokens: number;
  cacheReadTokens: number;
  /** All cache writes, 5-minute and 1-hour. */
  cacheWriteTokens: number;
  /** The part of the cache writes that has a 1-hour lifetime (0 when the response gives no split). */
  cacheWrite1hTokens: number;
  outputTokens: number;
  /** What the upstream says it charged, in US dollars (`usage.cost`); absent when the response had none. */
  costUsd?: number;
}

function num(v: unknown): number | undefined {
  return typeof v === "number" && Number.isFinite(v) ? v : undefined;
}

/**
 * Reads token usage from a JSON response or an SSE stream.
 * Input, cache read and cache write tokens are kept apart; the largest value across events wins for each.
 * Output: from the last event that has it. Cost: `usage.cost`, from the last event that has a valid one.
 */
export class UsageTracker {
  private input = 0;
  private cacheRead = 0;
  private cacheWrite = 0;
  private cacheWrite1h = 0;
  private output = 0;
  private cost: number | undefined;
  private buffer = "";
  private readonly decoder = new TextDecoder();
  private readonly body: string[] = [];
  /** Type and message of the last `error` event in an SSE stream. */
  streamError: string | undefined;

  constructor(private readonly sse: boolean) {}

  push(chunk: Uint8Array): void {
    const text = this.decoder.decode(chunk, { stream: true });
    if (!this.sse) {
      this.body.push(text);
      return;
    }
    this.buffer += text;
    let nl: number;
    while ((nl = this.buffer.indexOf("\n")) >= 0) {
      this.line(this.buffer.slice(0, nl));
      this.buffer = this.buffer.slice(nl + 1);
    }
  }

  /** Call once when the response has ended (or been cut off). */
  end(): Usage {
    const rest = this.decoder.decode();
    if (this.sse) {
      this.buffer += rest;
      if (this.buffer) this.line(this.buffer);
      this.buffer = "";
    } else {
      this.body.push(rest);
      try {
        this.event(JSON.parse(this.body.join("")));
      } catch {
        // not JSON (e.g. an error page): no usage
      }
    }
    return this.usage();
  }

  usage(): Usage {
    return {
      inputTokens: this.input,
      cacheReadTokens: this.cacheRead,
      cacheWriteTokens: this.cacheWrite,
      cacheWrite1hTokens: Math.min(this.cacheWrite1h, this.cacheWrite),
      outputTokens: this.output,
      ...(this.cost !== undefined ? { costUsd: this.cost } : {}),
    };
  }

  private line(raw: string): void {
    const line = raw.replace(/\r$/, "");
    if (!line.startsWith("data:")) return;
    const data = line.slice(5).trim();
    if (!data || data === "[DONE]") return;
    try {
      this.event(JSON.parse(data));
    } catch {
      // ignore malformed events
    }
  }

  private event(obj: unknown): void {
    if (typeof obj !== "object" || obj === null) return;
    if (this.sse && (obj as { type?: unknown }).type === "error") {
      const e = (obj as { error?: { type?: unknown; message?: unknown } }).error;
      const type = typeof e?.type === "string" ? e.type : "unknown";
      const message = typeof e?.message === "string" ? e.message : "";
      this.streamError = message ? `${type}: ${message}` : type;
    }
    const o = obj as { usage?: unknown; message?: { usage?: unknown } };
    for (const u of [o.message?.usage, o.usage]) {
      if (typeof u !== "object" || u === null) continue;
      const r = u as Record<string, unknown>;
      const input = num(r.input_tokens);
      if (input !== undefined) this.input = Math.max(this.input, input);
      const read = num(r.cache_read_input_tokens);
      if (read !== undefined) this.cacheRead = Math.max(this.cacheRead, read);
      const write = num(r.cache_creation_input_tokens);
      if (write !== undefined) this.cacheWrite = Math.max(this.cacheWrite, write);
      const split = r.cache_creation;
      if (typeof split === "object" && split !== null) {
        const h = num((split as Record<string, unknown>).ephemeral_1h_input_tokens);
        if (h !== undefined) this.cacheWrite1h = Math.max(this.cacheWrite1h, h);
      }
      const cost = num(r.cost);
      if (cost !== undefined && cost >= 0) this.cost = cost;
      const out = num(r.output_tokens);
      if (out !== undefined) this.output = out;
    }
  }
}
