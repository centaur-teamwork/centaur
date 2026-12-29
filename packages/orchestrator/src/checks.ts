export const MIN_KEY_BYTES = 32;

export function assertKey(what: string, key: Uint8Array): void {
  if (key.length < MIN_KEY_BYTES) {
    throw new Error(`${what} key must be at least ${MIN_KEY_BYTES} bytes, got ${key.length}`);
  }
}

export function assertId(name: string, value: number): void {
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new Error(`${name} must be a safe integer greater than 0, got ${value}`);
  }
}
