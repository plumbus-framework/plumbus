import { createHash } from 'node:crypto';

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
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record);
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

/** SHA-256 of canonical JSON. Approval bindings use this as the input digest. */
export function digestApprovalInput(input: unknown): string {
  const out = createBufferedSha256();
  writeCanonical(out, input);
  return out.digest();
}
