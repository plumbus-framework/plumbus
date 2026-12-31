// ── Observability: Metrics, Structured Logging, Health ──
// Provides metric counters, histograms, structured logger factory,
// and tracing context propagation for the Plumbus runtime.

import { maskSensitiveValues } from '../data/mask-fields.js';
import type { LoggerService } from '../types/context.js';

// ── Metrics ──

export interface MetricLabels {
  [key: string]: string;
}

export interface Counter {
  inc(labels?: MetricLabels, value?: number): void;
  get(labels?: MetricLabels): number;
}

export interface Histogram {
  observe(value: number, labels?: MetricLabels): void;
  getCount(labels?: MetricLabels): number;
  getSum(labels?: MetricLabels): number;
}

export interface Gauge {
  set(value: number, labels?: MetricLabels): void;
  get(labels?: MetricLabels): number;
}

export interface MetricsRegistry {
  counter(name: string, help: string): Counter;
  histogram(name: string, help: string): Histogram;
  gauge(name: string, help: string): Gauge;
  /** Prometheus-compatible text exposition */
  serialize(): string;
}

function escapeLabelValue(value: string): string {
  if (!value.includes('\\') && !value.includes('"') && !value.includes('\n')) {
    return value;
  }
  return value.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\n/g, '\\n');
}

/** Key for label lookup in maps (Prometheus-escaped so arbitrary values never collide) */
function labelKey(labels?: MetricLabels): string {
  if (!labels) return '';
  const keys = Object.keys(labels);
  const len = keys.length;
  if (len === 0) return '';
  if (len === 1) {
    const k = keys[0] as string;
    return `${k}="${escapeLabelValue(String(labels[k]))}"`;
  }
  if (len === 2) {
    const a = keys[0] as string;
    const b = keys[1] as string;
    return a < b
      ? `${a}="${escapeLabelValue(String(labels[a]))}",${b}="${escapeLabelValue(String(labels[b]))}"`
      : `${b}="${escapeLabelValue(String(labels[b]))}",${a}="${escapeLabelValue(String(labels[a]))}"`;
  }
  if (len <= 16) {
    for (let i = 1; i < len; i++) {
      const cur = keys[i] as string;
      let j = i - 1;
      while (j >= 0 && (keys[j] as string) > cur) {
        keys[j + 1] = keys[j] as string;
        j--;
      }
      keys[j + 1] = cur;
    }
  } else {
    keys.sort();
  }
  const first = keys[0] as string;
  let out = `${first}="${escapeLabelValue(String(labels[first]))}"`;
  for (let i = 1; i < len; i++) {
    const k = keys[i] as string;
    out += `,${k}="${escapeLabelValue(String(labels[k]))}"`;
  }
  return out;
}

export interface MetricsRegistryOptions {
  /** Maximum distinct label combinations tracked per metric before dropping new series (default: 10_000). */
  maxSeriesPerMetric?: number;
}

const DEFAULT_MAX_SERIES_PER_METRIC = 10_000;

/** Create an in-memory metrics registry (Prometheus-style) */
export function createMetricsRegistry(options?: MetricsRegistryOptions): MetricsRegistry {
  const maxSeriesPerMetric = Math.max(
    1,
    Math.floor(options?.maxSeriesPerMetric ?? DEFAULT_MAX_SERIES_PER_METRIC),
  );
  const counters = new Map<string, { help: string; values: Map<string, number> }>();
  const gauges = new Map<string, { help: string; values: Map<string, number> }>();
  const histograms = new Map<
    string,
    { help: string; values: Map<string, { count: number; sum: number }> }
  >();

  return {
    counter(name: string, help: string): Counter {
      let entry = counters.get(name);
      if (!entry) {
        entry = { help, values: new Map() };
        counters.set(name, entry);
      }
      return {
        inc(labels?: MetricLabels, value = 1) {
          const key = labelKey(labels);
          const existing = entry.values.get(key);
          if (existing === undefined) {
            if (entry.values.size >= maxSeriesPerMetric) return;
            entry.values.set(key, value);
          } else {
            entry.values.set(key, existing + value);
          }
        },
        get(labels?: MetricLabels) {
          return entry.values.get(labelKey(labels)) ?? 0;
        },
      };
    },

    histogram(name: string, help: string): Histogram {
      let entry = histograms.get(name);
      if (!entry) {
        entry = { help, values: new Map() };
        histograms.set(name, entry);
      }
      return {
        observe(value: number, labels?: MetricLabels) {
          const key = labelKey(labels);
          const existing = entry.values.get(key);
          if (!existing && entry.values.size >= maxSeriesPerMetric) return;
          const bucket = existing ?? { count: 0, sum: 0 };
          bucket.count++;
          bucket.sum += value;
          entry.values.set(key, bucket);
        },
        getCount(labels?: MetricLabels) {
          return entry.values.get(labelKey(labels))?.count ?? 0;
        },
        getSum(labels?: MetricLabels) {
          return entry.values.get(labelKey(labels))?.sum ?? 0;
        },
      };
    },

    gauge(name: string, help: string): Gauge {
      let entry = gauges.get(name);
      if (!entry) {
        entry = { help, values: new Map() };
        gauges.set(name, entry);
      }
      return {
        set(value: number, labels?: MetricLabels) {
          const key = labelKey(labels);
          if (entry.values.size >= maxSeriesPerMetric && !entry.values.has(key)) return;
          entry.values.set(key, value);
        },
        get(labels?: MetricLabels) {
          return entry.values.get(labelKey(labels)) ?? 0;
        },
      };
    },

    serialize(): string {
      const lines: string[] = [];

      for (const [name, entry] of counters) {
        lines.push(`# HELP ${name} ${entry.help}`);
        lines.push(`# TYPE ${name} counter`);
        for (const [key, value] of entry.values) {
          const labels = key ? `{${key}}` : '';
          lines.push(`${name}${labels} ${value}`);
        }
      }

      for (const [name, entry] of gauges) {
        lines.push(`# HELP ${name} ${entry.help}`);
        lines.push(`# TYPE ${name} gauge`);
        for (const [key, value] of entry.values) {
          const labels = key ? `{${key}}` : '';
          lines.push(`${name}${labels} ${value}`);
        }
      }

      for (const [name, entry] of histograms) {
        lines.push(`# HELP ${name} ${entry.help}`);
        lines.push(`# TYPE ${name} histogram`);
        for (const [key, value] of entry.values) {
          const labels = key ? `{${key}}` : '';
          lines.push(`${name}_count${labels} ${value.count}`);
          lines.push(`${name}_sum${labels} ${value.sum}`);
        }
      }

      return lines.join('\n');
    },
  };
}

// ── Built-in Plumbus Metrics ──

export interface PlumbusMetrics {
  requestDuration: Histogram;
  requestTotal: Counter;
  requestErrors: Counter;
  capabilityDuration: Histogram;
  capabilityTotal: Counter;
  eventEmitted: Counter;
  eventDelivered: Counter;
  eventFailed: Counter;
  eventUnrouted: Counter;
  eventDeliveryDuration: Histogram;
  flowStarted: Counter;
  flowCompleted: Counter;
  flowFailed: Counter;
  flowStepDuration: Histogram;
  /**
   * Claimed executions released because this worker lacks their definition
   * (`plumbus_flow_definition_unavailable_total`, labels `flow`, `reason`).
   */
  flowDefinitionUnavailable?: Counter;
  /**
   * Executions a worker pool's runner slots hold now, under flow lanes
   * (`plumbus_flow_lane_running`, label `lane`: `untenanted`, `tenanted`, or `lane:<name>`).
   */
  flowLaneRunning?: Gauge;
  /**
   * Flow-lane limits reached now (`plumbus_flow_lanes_full`, label `kind`: `tenant`, `flow`,
   * `lane`, `untenanted-reserve`); the executions they cover wait for a running one to end.
   */
  flowLanesFull?: Gauge;
  aiRequestDuration: Histogram;
  aiRequestTotal: Counter;
  outboxPending: Gauge;
  queueDepth: Gauge;
  registry: MetricsRegistry;
}

/** Create the standard set of Plumbus runtime metrics */
export function createPlumbusMetrics(registry?: MetricsRegistry): PlumbusMetrics {
  const reg = registry ?? createMetricsRegistry();
  return {
    requestDuration: reg.histogram(
      'plumbus_request_duration_ms',
      'HTTP request duration in milliseconds',
    ),
    requestTotal: reg.counter('plumbus_request_total', 'Total HTTP requests'),
    requestErrors: reg.counter('plumbus_request_errors_total', 'Total HTTP request errors'),
    capabilityDuration: reg.histogram(
      'plumbus_capability_duration_ms',
      'Capability execution duration in milliseconds',
    ),
    capabilityTotal: reg.counter('plumbus_capability_total', 'Total capability executions'),
    eventEmitted: reg.counter('plumbus_event_emitted_total', 'Total events emitted'),
    eventDelivered: reg.counter('plumbus_event_delivered_total', 'Total events delivered'),
    eventUnrouted: reg.counter(
      'plumbus_event_unrouted_total',
      'Events with no matching local consumer',
    ),
    eventFailed: reg.counter('plumbus_event_failed_total', 'Total event delivery failures'),
    eventDeliveryDuration: reg.histogram(
      'plumbus_event_delivery_duration_ms',
      'End-to-end event consumer delivery duration in milliseconds',
    ),
    flowStarted: reg.counter('plumbus_flow_started_total', 'Total flows started'),
    flowCompleted: reg.counter('plumbus_flow_completed_total', 'Total flows completed'),
    flowFailed: reg.counter('plumbus_flow_failed_total', 'Total flows failed'),
    flowStepDuration: reg.histogram(
      'plumbus_flow_step_duration_ms',
      'Flow step execution duration in milliseconds',
    ),
    flowDefinitionUnavailable: reg.counter(
      'plumbus_flow_definition_unavailable_total',
      'Claimed flow executions released because this worker lacks their definition',
    ),
    flowLaneRunning: reg.gauge(
      'plumbus_flow_lane_running',
      'Flow executions the worker runner slots hold now, per flow lane',
    ),
    flowLanesFull: reg.gauge(
      'plumbus_flow_lanes_full',
      'Flow lane limits reached now, per kind of limit',
    ),
    aiRequestDuration: reg.histogram(
      'plumbus_ai_request_duration_ms',
      'AI request duration in milliseconds',
    ),
    aiRequestTotal: reg.counter('plumbus_ai_request_total', 'Total AI requests'),
    outboxPending: reg.gauge('plumbus_outbox_pending', 'Current outbox pending/retry rows'),
    queueDepth: reg.gauge('plumbus_queue_depth', 'Current queue depth per logical queue'),
    registry: reg,
  };
}

// ── Structured Logger Factory ──

export interface StructuredLogEntry {
  level: 'info' | 'warn' | 'error' | 'debug';
  message: string;
  timestamp: string;
  correlationId?: string;
  tenantId?: string;
  actorId?: string;
  component?: string;
  metadata?: Record<string, unknown>;
}

export interface StructuredLoggerConfig {
  /** Base component name */
  component?: string;
  /** Correlation ID for request tracing */
  correlationId?: string;
  /** Tenant ID for tenant-scoped logging */
  tenantId?: string;
  /** Actor ID for audit trail */
  actorId?: string;
  /** Minimum log level to emit (default: "info") */
  minLevel?: 'debug' | 'info' | 'warn' | 'error';
  /** Metadata keys to redact (values replaced with `***MASKED***`, including nested keys) */
  maskKeys?: string[];
}

function resolveMaskKeySet(
  maskKeys: readonly string[] | ReadonlySet<string> | undefined,
): ReadonlySet<string> | undefined {
  if (!maskKeys) return undefined;
  if (!Array.isArray(maskKeys)) {
    const set = maskKeys as ReadonlySet<string>;
    return set.size > 0 ? set : undefined;
  }
  return maskKeys.length > 0 ? new Set(maskKeys) : undefined;
}

function maskLogMetadata(
  metadata: Record<string, unknown> | undefined,
  maskKeySet: ReadonlySet<string> | undefined,
): Record<string, unknown> | undefined {
  if (!metadata || !maskKeySet || maskKeySet.size === 0) return metadata;
  return maskSensitiveValues(metadata, maskKeySet) as Record<string, unknown>;
}

/** Wrap a logger so metadata keys in `maskKeys` are redacted before emit. */
export function withLogMasking(
  logger: LoggerService,
  maskKeys?: readonly string[] | ReadonlySet<string>,
): LoggerService {
  const maskKeySet = resolveMaskKeySet(maskKeys);
  if (!maskKeySet) return logger;
  return {
    debug: (message, metadata) => logger.debug(message, maskLogMetadata(metadata, maskKeySet)),
    info: (message, metadata) => logger.info(message, maskLogMetadata(metadata, maskKeySet)),
    warn: (message, metadata) => logger.warn(message, maskLogMetadata(metadata, maskKeySet)),
    error: (message, metadata) => logger.error(message, maskLogMetadata(metadata, maskKeySet)),
  };
}

const LOG_LEVEL_ORDER = { debug: 0, info: 1, warn: 2, error: 3 };

/** Create a structured JSON logger conforming to LoggerService */
export function createStructuredLogger(
  config?: Omit<StructuredLoggerConfig, 'maskKeys'> & {
    maskKeys?: readonly string[] | ReadonlySet<string>;
  },
): LoggerService {
  const baseFields = {
    component: config?.component,
    correlationId: config?.correlationId,
    tenantId: config?.tenantId,
    actorId: config?.actorId,
  };
  const minLevel = LOG_LEVEL_ORDER[config?.minLevel ?? 'info'];
  const maskKeySet = resolveMaskKeySet(config?.maskKeys);

  function emit(
    level: StructuredLogEntry['level'],
    message: string,
    metadata?: Record<string, unknown>,
  ): void {
    if (LOG_LEVEL_ORDER[level] < minLevel) return;

    const entry: StructuredLogEntry = {
      level,
      message,
      timestamp: new Date().toISOString(),
      ...baseFields,
      metadata: maskLogMetadata(metadata, maskKeySet),
    };

    const line = JSON.stringify(entry);
    switch (level) {
      case 'error':
        console.error(line);
        break;
      case 'warn':
        console.warn(line);
        break;
      default:
        console.info(line);
        break;
    }
  }

  return {
    debug: (message, metadata) => emit('debug', message, metadata),
    info: (message, metadata) => emit('info', message, metadata),
    warn: (message, metadata) => emit('warn', message, metadata),
    error: (message, metadata) => emit('error', message, metadata),
  };
}

// ── Tracing Context ──

export interface TraceContext {
  traceId: string;
  spanId: string;
  parentSpanId?: string;
}

let traceCounter = 0;

/** Generate a simple trace ID */
export function generateTraceId(): string {
  traceCounter++;
  return `trace-${Date.now()}-${traceCounter}`;
}

/** Generate a simple span ID */
export function generateSpanId(): string {
  traceCounter++;
  return `span-${Date.now()}-${traceCounter}`;
}

/** Create a new root trace context */
export function createTraceContext(): TraceContext {
  return {
    traceId: generateTraceId(),
    spanId: generateSpanId(),
  };
}

/** Create a child span from a parent trace context */
export function createChildSpan(parent: TraceContext): TraceContext {
  return {
    traceId: parent.traceId,
    spanId: generateSpanId(),
    parentSpanId: parent.spanId,
  };
}

// ── OpenTelemetry-Compatible Distributed Tracing ──

export type SpanKind = 'internal' | 'server' | 'client' | 'producer' | 'consumer';
export type SpanStatusCode = 'unset' | 'ok' | 'error';

export interface SpanOptions {
  kind?: SpanKind;
  attributes?: Record<string, string | number | boolean>;
  parentSpanId?: string;
}

export interface Span {
  readonly traceId: string;
  readonly spanId: string;
  readonly parentSpanId?: string;
  readonly name: string;
  readonly kind: SpanKind;
  readonly startTime: number;
  endTime?: number;
  status: SpanStatusCode;
  statusMessage?: string;
  attributes: Record<string, string | number | boolean>;

  /** Set an attribute on the span */
  setAttribute(key: string, value: string | number | boolean): void;
  /** Record an error on the span */
  recordError(error: Error): void;
  /** End the span with the current timestamp */
  end(): void;
}

export interface SpanExporter {
  export(spans: Span[]): void;
}

export interface Tracer {
  /** Start a new span, optionally as a child of the current context */
  startSpan(name: string, options?: SpanOptions): Span;
  /** Get all finished (exported) spans */
  getFinishedSpans(): Span[];
  /** Flush all finished spans to the exporter */
  flush(): void;
}

export interface TracerOptions {
  /** Maximum finished spans retained in memory before dropping oldest (default: 5_000). */
  maxFinishedSpans?: number;
}

const DEFAULT_MAX_FINISHED_SPANS = 5_000;

/** Create an in-memory tracer compatible with OpenTelemetry span semantics */
export function createTracer(
  traceId?: string,
  exporter?: SpanExporter,
  options?: TracerOptions,
): Tracer {
  const rootTraceId = traceId ?? generateTraceId();
  const maxFinishedSpans = Math.max(
    1,
    Math.floor(options?.maxFinishedSpans ?? DEFAULT_MAX_FINISHED_SPANS),
  );
  const finishedSpans: Span[] = [];
  let head = 0;

  function toOrderedSpans(): Span[] {
    if (finishedSpans.length < maxFinishedSpans || head === 0) return [...finishedSpans];
    return [...finishedSpans.slice(head), ...finishedSpans.slice(0, head)];
  }

  return {
    startSpan(name: string, spanOptions?: SpanOptions): Span {
      const span: Span = {
        traceId: rootTraceId,
        spanId: generateSpanId(),
        parentSpanId: spanOptions?.parentSpanId,
        name,
        kind: spanOptions?.kind ?? 'internal',
        startTime: Date.now(),
        status: 'unset',
        attributes: { ...spanOptions?.attributes },

        setAttribute(key: string, value: string | number | boolean) {
          span.attributes[key] = value;
        },

        recordError(error: Error) {
          span.status = 'error';
          span.statusMessage = error.message;
          span.attributes['error.type'] = error.name;
          span.attributes['error.message'] = error.message;
          if (error.stack) {
            span.attributes['error.stack'] = error.stack;
          }
        },

        end() {
          span.endTime = Date.now();
          if (span.status === 'unset') span.status = 'ok';
          if (finishedSpans.length < maxFinishedSpans) {
            finishedSpans.push(span);
          } else {
            finishedSpans[head] = span;
            head = (head + 1) % maxFinishedSpans;
          }
        },
      };

      return span;
    },

    getFinishedSpans() {
      return toOrderedSpans();
    },

    flush() {
      if (finishedSpans.length === 0) return;
      if (exporter) {
        exporter.export(toOrderedSpans());
      }
      finishedSpans.length = 0;
      head = 0;
    },
  };
}

// ── W3C Trace Context Propagation ──

export interface W3CTraceContext {
  version: string;
  traceId: string;
  parentId: string;
  traceFlags: number;
}

/** Parse a W3C traceparent header into structured trace context */
export function parseTraceparent(header: string): W3CTraceContext | null {
  // Format: version-traceId-parentId-traceFlags
  // e.g., "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01"
  const parts = header.trim().split('-');
  if (parts.length !== 4) return null;

  const [version, traceId, parentId, flags] = parts;
  if (!version || !traceId || !parentId || !flags) return null;
  if (version.length !== 2 || traceId.length !== 32 || parentId.length !== 16 || flags.length !== 2)
    return null;
  if (!/^[0-9a-f]+$/i.test(traceId) || !/^[0-9a-f]+$/i.test(parentId)) return null;

  return {
    version,
    traceId,
    parentId,
    traceFlags: parseInt(flags, 16),
  };
}

/** Format a trace context as a W3C traceparent header value */
export function formatTraceparent(ctx: W3CTraceContext): string {
  return `${ctx.version}-${ctx.traceId}-${ctx.parentId}-${ctx.traceFlags.toString(16).padStart(2, '0')}`;
}

/** Extract trace context from HTTP headers (case-insensitive lookup) */
export function extractTraceFromHeaders(
  headers: Record<string, string | string[] | undefined>,
): W3CTraceContext | null {
  const headerValue = headers.traceparent ?? headers.Traceparent ?? headers.TRACEPARENT;
  if (!headerValue) return null;
  const value = Array.isArray(headerValue) ? headerValue[0] : headerValue;
  if (!value) return null;
  return parseTraceparent(value);
}

/** Inject trace context into HTTP headers for propagation */
export function injectTraceHeaders(
  ctx: W3CTraceContext,
  headers: Record<string, string>,
): Record<string, string> {
  return {
    ...headers,
    traceparent: formatTraceparent(ctx),
  };
}
