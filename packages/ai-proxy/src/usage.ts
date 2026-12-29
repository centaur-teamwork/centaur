export interface Usage {
  inputTokens: number;
  outputTokens: number;
}

function num(v: unknown): number | undefined {
  return typeof v === "number" && Number.isFinite(v) ? v : undefined;
}

/**
 * Reads token usage from a JSON response or an SSE stream.
 * Input: input + cache creation + cache read, largest value across events wins.
 * Output: from the last event that has it.
 */
export class UsageTracker {
  private input = 0;
  private output = 0;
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
    return { inputTokens: this.input, outputTokens: this.output };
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
      const parts = [r.input_tokens, r.cache_creation_input_tokens, r.cache_read_input_tokens].map(num);
      if (parts.some((p) => p !== undefined)) {
        this.input = Math.max(this.input, parts.reduce<number>((a, p) => a + (p ?? 0), 0));
      }
      const out = num(r.output_tokens);
      if (out !== undefined) this.output = out;
    }
  }
}
