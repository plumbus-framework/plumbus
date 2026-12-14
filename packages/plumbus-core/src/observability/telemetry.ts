import { randomBytes } from 'node:crypto';

// No baggage, identity, exception or request fields enter this contract.
const CARRIER_RE = /^00-(?!0{32}-)[a-f0-9]{32}-(?!0{16}-)[a-f0-9]{16}-[a-f0-9]{2}$/;
const SPAN_NAME_RE = /^[A-Za-z][A-Za-z0-9_.:-]{0,159}(?![\s\S])/;

const TELEMETRY_KINDS: ReadonlySet<string> = new Set(['request', 'capability', 'worker_step']);
const TELEMETRY_OUTCOMES: ReadonlySet<string> = new Set(['ok', 'error', 'refused', 'cancelled']);
const TELEMETRY_CODES: ReadonlySet<string> = new Set([
  'internal',
  'validation',
  'forbidden',
  'unauthorized',
  'notFound',
  'conflict',
  'cancelled',
]);

export type TelemetrySpanCode =
  | 'internal'
  | 'validation'
  | 'forbidden'
  | 'unauthorized'
  | 'notFound'
  | 'conflict'
  | 'cancelled';

export interface CompletedTelemetrySpan {
  readonly traceparent: string;
  readonly parentSpanId: string;
  readonly kind: 'request' | 'capability' | 'worker_step';
  readonly name: string;
  readonly startedAt: string;
  readonly durationMs: number;
  readonly outcome: 'ok' | 'error' | 'refused' | 'cancelled';
  readonly code?: TelemetrySpanCode;
}
export type TelemetrySpanHook = (span: CompletedTelemetrySpan) => void | Promise<void>;

// Pool 4 KiB of CSPRNG bytes (512 8-byte span ids per syscall) to avoid per-span OpenSSL calls.
const SPAN_ID_POOL_BYTES = 4096;
let spanIdPool: Buffer | undefined;
let spanIdPoolOffset = SPAN_ID_POOL_BYTES;

function nextSpanId(): string {
  for (;;) {
    if (!spanIdPool || spanIdPoolOffset + 8 > SPAN_ID_POOL_BYTES) {
      spanIdPool = randomBytes(SPAN_ID_POOL_BYTES);
      spanIdPoolOffset = 0;
    }
    const id = spanIdPool.toString('hex', spanIdPoolOffset, spanIdPoolOffset + 8);
    spanIdPoolOffset += 8;
    if (id !== '0000000000000000') return id;
  }
}

/** Only standard opaque W3C ids and flags; invalid and legacy carriers stay absent. */
export function validatedTraceparent(value: unknown): string | undefined {
  return typeof value === 'string' && value.length === 55 && CARRIER_RE.test(value)
    ? value
    : undefined;
}

/** Derive a real child without resampling. Hook delivery never delays the work. */
export function startTelemetrySpan(
  parent: unknown,
  kind: CompletedTelemetrySpan['kind'],
  name: string,
  hook?: TelemetrySpanHook,
) {
  const valid = validatedTraceparent(parent);
  if (!valid) {
    return {
      traceparent: undefined as string | undefined,
      finish(_outcome: CompletedTelemetrySpan['outcome'], _code?: unknown) {
        /* no valid parent carrier */
      },
    };
  }
  const traceId = valid.slice(3, 35);
  const parentSpanId = valid.slice(36, 52);
  const flags = valid.slice(53, 55);
  const traceparent = `00-${traceId}-${nextSpanId()}-${flags}`;
  const sampled = (Number.parseInt(flags, 16) & 1) === 1;
  const record = hook !== undefined && sampled;
  const startedAt = record ? new Date().toISOString() : '';
  const started = record ? performance.now() : 0;
  let ended = false;
  return {
    traceparent: traceparent as string | undefined,
    finish(outcome: CompletedTelemetrySpan['outcome'], code?: unknown) {
      if (ended) return;
      ended = true;
      if (!record || !hook) return;
      if (!TELEMETRY_KINDS.has(kind) || !TELEMETRY_OUTCOMES.has(outcome)) return;
      if (typeof name !== 'string' || !SPAN_NAME_RE.test(name)) return;
      const durationMs = performance.now() - started;
      if (!Number.isFinite(durationMs) || durationMs < 0) return;
      const safeCode =
        typeof code === 'string' && TELEMETRY_CODES.has(code)
          ? (code as TelemetrySpanCode)
          : undefined;
      const span: CompletedTelemetrySpan = Object.freeze({
        traceparent,
        parentSpanId,
        kind,
        name,
        startedAt,
        durationMs,
        outcome,
        ...(safeCode !== undefined ? { code: safeCode } : {}),
      });
      try {
        void Promise.resolve(hook(span)).catch(() => {});
      } catch {
        /* diagnostics never change execution */
      }
    },
  };
}
