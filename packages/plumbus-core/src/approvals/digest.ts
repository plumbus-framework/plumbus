import { createHash } from 'node:crypto';
import { PlumbusError } from '../errors/index.js';
import { ErrorCode } from '../types/enums.js';

const HASH_FLUSH_THRESHOLD = 4096;

interface BufferedSha256 {
  write(chunk: string): void;
  digest(): string;
}

function createBufferedSha256(): BufferedSha256 {
  const hash = createHash('sha256');
  let buffer = '';
  return {
    write(chunk: string) {
      buffer += chunk;
      if (buffer.length >= HASH_FLUSH_THRESHOLD) {
        hash.update(buffer);
        buffer = '';
      }
    },
    digest() {
      if (buffer.length > 0) {
        hash.update(buffer);
        buffer = '';
      }
      return hash.digest('hex');
    },
  };
}

function isPlainObject(value: object): boolean {
  const proto = Object.getPrototypeOf(value);
  return proto === null || proto === Object.prototype;
}

function writeCanonical(out: BufferedSha256, value: unknown): void {
  if (value === null) {
    out.write('null');
    return;
  }
  const type = typeof value;
  if (type === 'string') {
    out.write(JSON.stringify(value));
    return;
  }
  if (type === 'number') {
    out.write(Number.isFinite(value as number) ? String(value) : 'null');
    return;
  }
  if (type === 'boolean') {
    out.write(value ? 'true' : 'false');
    return;
  }
  // A bigint and a Date are written as tokens no JSON value can produce (`<digits>n`,
  // `Date(<epoch ms>)`), so they neither collide with each other nor with any plain JSON input,
  // whose digest is unchanged.
  if (type === 'bigint') {
    out.write(`${String(value)}n`);
    return;
  }
  if (type !== 'object') {
    out.write('null');
    return;
  }
  if (Array.isArray(value)) {
    out.write('[');
    for (let i = 0; i < value.length; i += 1) {
      if (i > 0) out.write(',');
      writeCanonical(out, value[i]);
    }
    out.write(']');
    return;
  }
  if (value instanceof Date) {
    out.write(`Date(${String(value.getTime())})`);
    return;
  }
  // `Map` and `Set` keep their state outside own enumerable properties, so they are written as
  // tagged tokens (`Map([[k,v],…])`, `Set([…])`, insertion order) instead of collapsing to `{}`.
  if (value instanceof Map || value instanceof Set) {
    out.write(value instanceof Map ? 'Map(' : 'Set(');
    writeCanonical(out, value instanceof Map ? [...value.entries()] : [...value.values()]);
    out.write(')');
    return;
  }
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record);
  if (keys.length === 0 && !isPlainObject(record)) {
    // Other class instances whose state lives outside own enumerable properties (`URL`,
    // `RegExp`, a boxed primitive, …) are written as `<Constructor>(<JSON of String(value)>)`.
    const text = String(record);
    const name = record.constructor?.name ?? 'Object';
    if (!/^\[object [^\]]*\]$/.test(text)) {
      out.write(`${name}(${JSON.stringify(text)})`);
      return;
    }
    // A value with no readable state would otherwise digest the same as every other such
    // value, so it is refused instead of collapsed.
    throw new PlumbusError(
      ErrorCode.Validation,
      'Approval input contains a value that cannot be digested',
      { reason: 'unsupported-approval-input', type: record.constructor?.name ?? 'object' },
    );
  }
  if (keys.length > 1) keys.sort();
  out.write('{');
  let wrote = false;
  for (let i = 0; i < keys.length; i += 1) {
    const key = keys[i] as string;
    const entry = record[key];
    if (entry === undefined || typeof entry === 'function' || typeof entry === 'symbol') continue;
    if (wrote) out.write(',');
    wrote = true;
    out.write(JSON.stringify(key));
    out.write(':');
    writeCanonical(out, entry);
  }
  out.write('}');
}

/**
 * SHA-256 of canonical JSON. Approval bindings use this as the input digest.
 *
 * Plain JSON values digest as sorted-key JSON. A `bigint` digests as `<digits>n` and a `Date`
 * as `Date(<epoch ms>)`, a `Map`/`Set` as `Map([…])`/`Set([…])`, and another non-plain object with
 * no own enumerable properties (`URL`, `RegExp`, boxed primitives) as `<Constructor>("<String()>")`,
 * so distinct values never share a digest. A value with no readable state at all (its `String()`
 * is `[object …]`) throws a `validation` `PlumbusError` (`reason: 'unsupported-approval-input'`)
 * rather than digesting as `{}`.
 */
export function digestApprovalInput(input: unknown): string {
  const out = createBufferedSha256();
  writeCanonical(out, input);
  return out.digest();
}
