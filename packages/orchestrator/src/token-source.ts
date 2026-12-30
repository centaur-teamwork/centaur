export interface TokenSourceOptions {
  mint(): Promise<{ token: string; expiresAt: Date }>;
  now(): Date;
  /** A new token is made when less than this remains. Default 10 minutes. */
  minRemainingMs?: number;
  /** Called with each new token (for example to hide it in logs). */
  onToken?(token: string): void;
}

/** Hands out an installation token and makes a new one when less than 10 minutes remain. A failed mint is retried on the next call. */
export function createTokenSource(opts: TokenSourceOptions): { get(): Promise<string> } {
  const minRemaining = opts.minRemainingMs ?? 10 * 60_000;
  let current: { token: string; expiresAt: Date } | undefined;
  return {
    async get() {
      if (current === undefined || current.expiresAt.getTime() - opts.now().getTime() < minRemaining) {
        const fresh = await opts.mint();
        opts.onToken?.(fresh.token);
        current = fresh;
      }
      return current.token;
    },
  };
}
