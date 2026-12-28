export function sanitizeTabField(s: string | null | undefined): string {
  return String(s ?? '').replace(/[\r\n\t]/g, ' ');
}

export type U64WireValue = number | bigint | string;

const U64_MAX_BIGINT = (1n << 64n) - 1n;

export function formatU64WireValue(val: U64WireValue, fieldName: string): string {
  if (typeof val === 'bigint') {
    if (val < 0n || val > U64_MAX_BIGINT) {
      throw new Error(`${fieldName}: u64 out of range (${val.toString()})`);
    }
    return val.toString(10);
  }
  if (typeof val === 'string') {
    const t = val.trim();
    if (!/^\d+$/.test(t)) {
      throw new Error(`${fieldName}: invalid u64 decimal string "${val}"`);
    }
    const bi = BigInt(t);
    if (bi > U64_MAX_BIGINT) {
      throw new Error(`${fieldName}: u64 exceeds 2^64-1 (${t})`);
    }
    return bi.toString(10);
  }
  if (typeof val === 'number') {
    if (!Number.isFinite(val) || !Number.isInteger(val) || val < 0 || !Number.isSafeInteger(val)) {
      throw new Error(`${fieldName}: number must be a non-negative safe integer (use bigint or decimal string for >2^53-1), got ${val}`);
    }
    return String(val);
  }
  throw new Error(`${fieldName}: unsupported u64 value type`);
}

export function parseStrictFiniteNumber(tok: string | undefined, context: string): number {
  if (tok === undefined || tok.trim() === '') {
    throw new Error(`${context}: missing numeric token`);
  }
  const n = Number(tok);
  if (!Number.isFinite(n)) {
    throw new Error(`${context}: expected finite number, got "${tok}"`);
  }
  return n;
}

export function parseStrictNonNegInt(tok: string | undefined, context: string): number {
  if (tok === undefined || !/^\d+$/.test(tok.trim())) {
    throw new Error(`${context}: expected strict non-negative integer, got "${tok ?? ''}"`);
  }
  const n = Number(tok.trim());
  if (!Number.isSafeInteger(n) || n < 0) {
    throw new Error(`${context}: integer out of safe range, got "${tok}"`);
  }
  return n;
}

const I128_MIN_BIGINT = -(1n << 127n);
const I128_MAX_BIGINT = (1n << 127n) - 1n;

export function parseStrictI128Token(
  tok: string | undefined,
  context: string,
  opts: { nonNegative?: boolean } = {},
): { str: string; bigint: bigint; num: number; safeInteger: boolean } {
  if (tok === undefined || !/^-?\d+$/.test(tok.trim())) {
    throw new Error(`${context}: expected strict decimal integer (i128), got "${tok ?? ''}"`);
  }
  const bi = BigInt(tok.trim());
  if (bi < I128_MIN_BIGINT || bi > I128_MAX_BIGINT) {
    throw new Error(`${context}: i128 overflow "${tok}"`);
  }
  if (opts.nonNegative && bi < 0n) {
    throw new Error(`${context}: expected non-negative i128 integer, got "${tok}"`);
  }
  const safeInteger = bi >= BigInt(Number.MIN_SAFE_INTEGER) && bi <= BigInt(Number.MAX_SAFE_INTEGER);
  return {
    str: bi.toString(10),
    bigint: bi,
    num: Number(bi),
    safeInteger,
  };
}

export function parseStrictU64Token(tok: string | undefined, context: string): { u64: string; num: number } {
  if (tok === undefined || !/^\d+$/.test(tok.trim())) {
    throw new Error(`${context}: expected unsigned decimal u64 integer, got "${tok ?? ''}"`);
  }
  const bi = BigInt(tok.trim());
  if (bi > U64_MAX_BIGINT) {
    throw new Error(`${context}: u64 overflow "${tok}"`);
  }
  return { u64: bi.toString(10), num: Number(bi) };
}
