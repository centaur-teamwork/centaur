// Which resolved addresses a tunnel must never reach.
import { isIP } from "node:net";

function parseV4(s: string): number[] | undefined {
  const parts = s.split(".");
  if (parts.length !== 4) return undefined;
  const out: number[] = [];
  for (const p of parts) {
    if (!/^[0-9]{1,3}$/.test(p)) return undefined;
    const n = Number(p);
    if (n > 255) return undefined;
    out.push(n);
  }
  return out;
}

function isBlockedV4(o: readonly number[]): boolean {
  const a = o[0] ?? 0;
  const b = o[1] ?? 0;
  const c = o[2] ?? 0;
  if (a === 0) return true; // unspecified / "this network"
  if (a === 10) return true;
  if (a === 100 && b >= 64 && b <= 127) return true; // carrier-grade NAT
  if (a === 127) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 192 && b === 0 && c === 0) return true; // IETF protocol assignments
  if (a >= 224) return true; // multicast, reserved, broadcast
  return false;
}

/** Expand an IPv6 text address into 8 16-bit groups. */
function parseV6(input: string): number[] | undefined {
  let s = input;
  const zone = s.indexOf("%");
  if (zone >= 0) s = s.slice(0, zone);
  const lastColon = s.lastIndexOf(":");
  const tail = s.slice(lastColon + 1);
  if (tail.includes(".")) {
    const v4 = parseV4(tail);
    if (!v4) return undefined;
    const hex = (x: number, y: number) => ((x << 8) | y).toString(16);
    s = s.slice(0, lastColon + 1) + hex(v4[0] ?? 0, v4[1] ?? 0) + ":" + hex(v4[2] ?? 0, v4[3] ?? 0);
  }
  const halves = s.split("::");
  if (halves.length > 2) return undefined;
  const toGroups = (h: string) => (h === "" ? [] : h.split(":"));
  const head = toGroups(halves[0] ?? "");
  const rest = halves.length === 2 ? toGroups(halves[1] ?? "") : [];
  let groups: string[];
  if (halves.length === 2) {
    const fill = 8 - head.length - rest.length;
    if (fill < 1) return undefined;
    groups = [...head, ...Array<string>(fill).fill("0"), ...rest];
  } else {
    groups = head;
  }
  if (groups.length !== 8) return undefined;
  const out: number[] = [];
  for (const g of groups) {
    if (!/^[0-9a-f]{1,4}$/i.test(g)) return undefined;
    out.push(parseInt(g, 16));
  }
  return out;
}

function v4FromGroups(hi: number, lo: number): number[] {
  return [hi >> 8, hi & 255, lo >> 8, lo & 255];
}

/** True if the address is one a tunnel must not reach. Unparseable input counts as blocked. */
export function isPrivateAddress(address: string): boolean {
  const kind = isIP(address);
  if (kind === 4) {
    const o = parseV4(address);
    return o === undefined || isBlockedV4(o);
  }
  if (kind === 6) {
    const g = parseV6(address);
    if (!g) return true;
    const [g0, g1, g2, g3, g4, g5, g6, g7] = g as [number, number, number, number, number, number, number, number];
    const firstFiveZero = g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0;
    if (firstFiveZero && g5 === 0xffff) return isBlockedV4(v4FromGroups(g6, g7)); // IPv4-mapped
    if (firstFiveZero && g5 === 0) return true; // ::, ::1 and deprecated IPv4-compatible
    if (g0 === 0x64 && g1 === 0xff9b && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0) {
      return isBlockedV4(v4FromGroups(g6, g7)); // NAT64
    }
    if ((g0 & 0xfe00) === 0xfc00) return true; // unique local
    if ((g0 & 0xffc0) === 0xfe80) return true; // link-local
    if ((g0 & 0xffc0) === 0xfec0) return true; // deprecated site-local
    if ((g0 & 0xff00) === 0xff00) return true; // multicast
    if (g0 === 0x2002) return isBlockedV4(v4FromGroups(g1, g2)); // 6to4
    return false;
  }
  return true;
}
