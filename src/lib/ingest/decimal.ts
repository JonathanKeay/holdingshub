// Exact decimal arithmetic for reconciliation (broker ingestion step 4,
// Step 2; docs/BROKER-INGESTION-DESIGN.md §8, §17).
//
// Broker-neutral. Reconciliation compares figures exactly, never with a
// tolerance, so every amount is held as an exact decimal (coefficient ×
// 10^exponent, BigInt) built from the text the broker or the database wrote.
// Floating point is never used for a comparison. Rounding happens only where
// a rule names it (the broker's stated rounding, or "to the penny"), always
// half away from zero, and the rounded and unrounded figures are both kept.

export type Dec = { readonly c: bigint; readonly e: number };

const B0 = BigInt(0);
const B1 = BigInt(1);
const B10 = BigInt(10);
const DECIMAL_RE = /^([+-]?)(\d+)?(?:\.(\d*))?(?:[eE]([+-]?\d+))?$/;

export const ZERO: Dec = { c: B0, e: 0 };

/** Exact decimal from plain number text ("-10.5", "1e-7"). Anything else throws. */
export function dec(text: string): Dec {
  const t = String(text).trim();
  const m = DECIMAL_RE.exec(t);
  if (!m || ((m[2] ?? '') === '' && (m[3] ?? '') === '')) throw new Error(`not a number: "${text}"`);
  const frac = m[3] ?? '';
  const c = BigInt((m[2] ?? '') + frac || '0') * (m[1] === '-' ? -B1 : B1);
  return { c, e: Number(m[4] ?? 0) - frac.length };
}

/**
 * The exact decimal a JavaScript number stands for in its shortest text form
 * (String(n)): what the database's numeric value was read as. Not finite throws.
 */
export function decFromNumber(n: number): Dec {
  if (typeof n !== 'number' || !Number.isFinite(n)) throw new Error(`not a finite number: ${String(n)}`);
  return dec(String(n));
}

function align(a: Dec, b: Dec): [bigint, bigint, number] {
  const e = Math.min(a.e, b.e);
  return [a.c * B10 ** BigInt(a.e - e), b.c * B10 ** BigInt(b.e - e), e];
}

export function add(a: Dec, b: Dec): Dec {
  const [x, y, e] = align(a, b);
  return { c: x + y, e };
}
export function neg(a: Dec): Dec {
  return { c: -a.c, e: a.e };
}
export function sub(a: Dec, b: Dec): Dec {
  return add(a, neg(b));
}
export function mul(a: Dec, b: Dec): Dec {
  return { c: a.c * b.c, e: a.e + b.e };
}
export function sum(xs: Iterable<Dec>): Dec {
  let s = ZERO;
  for (const x of xs) s = add(s, x);
  return s;
}
export function cmp(a: Dec, b: Dec): -1 | 0 | 1 {
  const [x, y] = align(a, b);
  return x < y ? -1 : x > y ? 1 : 0;
}
export function eq(a: Dec, b: Dec): boolean {
  return cmp(a, b) === 0;
}
export function isZero(a: Dec): boolean {
  return a.c === B0;
}
export function abs(a: Dec): Dec {
  return a.c < B0 ? neg(a) : a;
}

/** Rounded to `dp` decimal places, half away from zero. */
export function round(a: Dec, dp: number): Dec {
  if (a.e >= -dp) return a;
  const drop = BigInt(-dp - a.e);
  const p = B10 ** drop;
  const neg_ = a.c < B0;
  const m = neg_ ? -a.c : a.c;
  let q = m / p;
  const r = m % p;
  if (r * BigInt(2) >= p) q += B1;
  return { c: neg_ ? -q : q, e: -dp };
}

/** True when `a` has no digits beyond `dp` decimal places. */
export function hasAtMostDp(a: Dec, dp: number): boolean {
  return eq(round(a, dp), a);
}

/** Plain text, without trailing zeros ("-10.977467", "0"). */
export function str(a: Dec): string {
  let c = a.c;
  let e = a.e;
  while (c !== B0 && e < 0 && c % B10 === B0) { c /= B10; e++; }
  if (c === B0) return '0';
  const negative = c < B0;
  let digits = (negative ? -c : c).toString();
  if (e >= 0) return (negative ? '-' : '') + digits + '0'.repeat(e);
  if (digits.length + e <= 0) digits = '0'.repeat(1 - (digits.length + e)) + digits;
  const at = digits.length + e;
  return (negative ? '-' : '') + digits.slice(0, at) + '.' + digits.slice(at);
}

/** Text with exactly `dp` decimal places (rounded half away from zero), e.g. for pennies. */
export function fixed(a: Dec, dp: number): string {
  const r = round(a, dp);
  const s = str(r);
  if (dp === 0) return s;
  const [i, f = ''] = s.split('.');
  return `${i}.${f.padEnd(dp, '0')}`;
}
