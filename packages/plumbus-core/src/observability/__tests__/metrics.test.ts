import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  createChildSpan,
  createMetricsRegistry,
  createPlumbusMetrics,
  createStructuredLogger,
  createTraceContext,
  createTracer,
  generateSpanId,
  generateTraceId,
  withLogMasking,
} from '../metrics.js';

// ── Tests ──

describe('Observability', () => {
  describe('MetricsRegistry', () => {
    it('creates a registry with counter, histogram, and serialize', () => {
      const registry = createMetricsRegistry();
      expect(registry).toHaveProperty('counter');
      expect(registry).toHaveProperty('histogram');
      expect(registry).toHaveProperty('serialize');
    });

    describe('counter', () => {
      it('starts at 0', () => {
        const registry = createMetricsRegistry();
        const counter = registry.counter('test_counter', 'A test counter');
        expect(counter.get()).toBe(0);
      });

      it('increments by 1 by default', () => {
        const registry = createMetricsRegistry();
        const counter = registry.counter('test_counter', 'A test counter');
        counter.inc();
        expect(counter.get()).toBe(1);
      });

      it('increments by a custom value', () => {
        const registry = createMetricsRegistry();
        const counter = registry.counter('test_counter', 'A test counter');
        counter.inc(undefined, 5);
        expect(counter.get()).toBe(5);
      });

      it('supports labeled counters independently', () => {
        const registry = createMetricsRegistry();
        const counter = registry.counter('http_requests', 'Total HTTP requests');
        counter.inc({ method: 'GET' }, 3);
        counter.inc({ method: 'POST' }, 2);
        expect(counter.get({ method: 'GET' })).toBe(3);
        expect(counter.get({ method: 'POST' })).toBe(2);
        expect(counter.get()).toBe(0); // unlabeled is separate
      });

      it('accumulates increments', () => {
        const registry = createMetricsRegistry();
        const counter = registry.counter('test', 't');
        counter.inc();
        counter.inc();
        counter.inc();
        expect(counter.get()).toBe(3);
      });

      it('returns the same counter instance for the same name', () => {
        const registry = createMetricsRegistry();
        const c1 = registry.counter('my_counter', 'help');
        c1.inc();
        const c2 = registry.counter('my_counter', 'help');
        expect(c2.get()).toBe(1);
      });
    });

    describe('histogram', () => {
      it('starts with count 0 and sum 0', () => {
        const registry = createMetricsRegistry();
        const h = registry.histogram('test_histogram', 'A test histogram');
        expect(h.getCount()).toBe(0);
        expect(h.getSum()).toBe(0);
      });

      it('tracks count and sum of observations', () => {
        const registry = createMetricsRegistry();
        const h = registry.histogram('duration', 'Duration');
        h.observe(10);
        h.observe(20);
        h.observe(30);
        expect(h.getCount()).toBe(3);
        expect(h.getSum()).toBe(60);
      });

      it('supports labeled histograms independently', () => {
        const registry = createMetricsRegistry();
        const h = registry.histogram('request_duration', 'Request duration');
        h.observe(100, { route: '/api' });
        h.observe(200, { route: '/api' });
        h.observe(50, { route: '/health' });
        expect(h.getCount({ route: '/api' })).toBe(2);
        expect(h.getSum({ route: '/api' })).toBe(300);
        expect(h.getCount({ route: '/health' })).toBe(1);
        expect(h.getSum({ route: '/health' })).toBe(50);
      });

      it('returns the same histogram instance for the same name', () => {
        const registry = createMetricsRegistry();
        const h1 = registry.histogram('my_hist', 'help');
        h1.observe(42);
        const h2 = registry.histogram('my_hist', 'help');
        expect(h2.getCount()).toBe(1);
        expect(h2.getSum()).toBe(42);
      });
    });

    describe('serialize', () => {
      it('serializes empty registry to empty string', () => {
        const registry = createMetricsRegistry();
        expect(registry.serialize()).toBe('');
      });

      it('serializes counters in Prometheus format', () => {
        const registry = createMetricsRegistry();
        const c = registry.counter('http_total', 'Total HTTP requests');
        c.inc();
        c.inc();
        const output = registry.serialize();
        expect(output).toContain('# HELP http_total Total HTTP requests');
        expect(output).toContain('# TYPE http_total counter');
        expect(output).toContain('http_total 2');
      });

      it('serializes labeled counters with label syntax', () => {
        const registry = createMetricsRegistry();
        const c = registry.counter('http_total', 'Total');
        c.inc({ method: 'GET' }, 5);
        const output = registry.serialize();
        expect(output).toContain('http_total{method="GET"} 5');
      });

      it('serializes histograms with _count and _sum suffixes', () => {
        const registry = createMetricsRegistry();
        const h = registry.histogram('latency', 'Latency');
        h.observe(10);
        h.observe(20);
        const output = registry.serialize();
        expect(output).toContain('# HELP latency Latency');
        expect(output).toContain('# TYPE latency histogram');
        expect(output).toContain('latency_count 2');
        expect(output).toContain('latency_sum 30');
      });

      it('serializes multiple metrics together', () => {
        const registry = createMetricsRegistry();
        registry.counter('a_counter', 'A').inc();
        registry.histogram('b_hist', 'B').observe(99);
        const output = registry.serialize();
        expect(output).toContain('a_counter');
        expect(output).toContain('b_hist');
      });

      it('sorts labels deterministically', () => {
        const registry = createMetricsRegistry();
        const c = registry.counter('test', 'test');
        c.inc({ z: '1', a: '2' });
        const output = registry.serialize();
        // Labels should be sorted: a="2",z="1"
        expect(output).toContain('test{a="2",z="1"} 1');
      });

      it('produces deterministic keys and value parity for 0, 1, 2, 5, and >16 labels regardless of insertion order', () => {
        const registry = createMetricsRegistry();
        const c = registry.counter('multi_label_total', 'Multi-label counter');
        const h = registry.histogram('multi_label_ms', 'Multi-label histogram');
        const g = registry.gauge('multi_label_gauge', 'Multi-label gauge');

        // 0 labels: undefined and empty object share the unlabeled series
        c.inc();
        c.inc({}, 2);
        expect(c.get()).toBe(3);
        expect(c.get({})).toBe(3);

        // 1 label
        c.inc({ consumer: 'orders.created' }, 4);
        expect(c.get({ consumer: 'orders.created' })).toBe(4);

        // 2 labels: both key orders map to the exact same series
        c.inc({ kind: 'query', capability: 'orders.getOrder' }, 2);
        c.inc({ capability: 'orders.getOrder', kind: 'query' }, 3);
        expect(c.get({ capability: 'orders.getOrder', kind: 'query' })).toBe(5);
        expect(c.get({ kind: 'query', capability: 'orders.getOrder' })).toBe(5);

        // 5 labels: reversed insertion order maps to the same sorted series
        const fiveA = {
          tenant: 't1',
          domain: 'orders',
          status: '200',
          route: '/api/orders/create',
          method: 'POST',
        };
        const fiveB = {
          method: 'POST',
          route: '/api/orders/create',
          status: '200',
          domain: 'orders',
          tenant: 't1',
        };
        c.inc(fiveA, 1);
        c.inc(fiveB, 6);
        h.observe(12, fiveA);
        h.observe(18, fiveB);
        g.set(42, fiveA);
        expect(c.get(fiveB)).toBe(7);
        expect(h.getCount(fiveB)).toBe(2);
        expect(h.getSum(fiveA)).toBe(30);
        expect(g.get(fiveB)).toBe(42);

        // >16 labels (exercises Array.sort fallback path)
        const manyA: Record<string, string> = {};
        const manyB: Record<string, string> = {};
        for (let i = 19; i >= 0; i--) {
          manyA[`k${String(i).padStart(2, '0')}`] = `v${i}`;
        }
        for (let i = 0; i < 20; i++) {
          manyB[`k${String(i).padStart(2, '0')}`] = `v${i}`;
        }
        c.inc(manyA, 2);
        c.inc(manyB, 3);
        expect(c.get(manyB)).toBe(5);

        const serialized = registry.serialize();
        expect(serialized).toContain('multi_label_total 3');
        expect(serialized).toContain('multi_label_total{consumer="orders.created"} 4');
        expect(serialized).toContain(
          'multi_label_total{capability="orders.getOrder",kind="query"} 5',
        );
        expect(serialized).toContain(
          'multi_label_total{domain="orders",method="POST",route="/api/orders/create",status="200",tenant="t1"} 7',
        );
      });

      it('escapes Prometheus special characters in label values so distinct label sets never collide', () => {
        const registry = createMetricsRegistry();
        const c = registry.counter('escape_collision_total', 'Escape collision check');
        c.inc({ Z: '1",a="2' }, 1);
        c.inc({ a: '2', Z: '1' }, 4);
        expect(c.get({ Z: '1",a="2' })).toBe(1);
        expect(c.get({ a: '2', Z: '1' })).toBe(4);

        const serialized = registry.serialize();
        expect(serialized).toContain('escape_collision_total{Z="1\\",a=\\"2"} 1');
        expect(serialized).toContain('escape_collision_total{Z="1",a="2"} 4');
      });
    });
  });

  describe('PlumbusMetrics', () => {
    it('creates all standard worker/runtime metrics', () => {
      const metrics = createPlumbusMetrics();
      expect(metrics.requestDuration).toBeDefined();
      expect(metrics.requestTotal).toBeDefined();
      expect(metrics.requestErrors).toBeDefined();
      expect(metrics.capabilityDuration).toBeDefined();
      expect(metrics.capabilityTotal).toBeDefined();
      expect(metrics.eventEmitted).toBeDefined();
      expect(metrics.eventDelivered).toBeDefined();
      expect(metrics.eventFailed).toBeDefined();
      expect(metrics.eventDeliveryDuration).toBeDefined();
      expect(metrics.flowStarted).toBeDefined();
      expect(metrics.flowCompleted).toBeDefined();
      expect(metrics.flowFailed).toBeDefined();
      expect(metrics.flowStepDuration).toBeDefined();
      expect(metrics.aiRequestDuration).toBeDefined();
      expect(metrics.aiRequestTotal).toBeDefined();
      expect(metrics.outboxPending).toBeDefined();
      expect(metrics.queueDepth).toBeDefined();
    });

    it('serializes gauge metrics', () => {
      const metrics = createPlumbusMetrics();
      metrics.outboxPending.set(3);
      metrics.queueDepth.set(7, { queue: 'events' });
      const output = metrics.registry.serialize();
      expect(output).toContain('# TYPE plumbus_outbox_pending gauge');
      expect(output).toContain('plumbus_outbox_pending 3');
      expect(output).toContain('plumbus_queue_depth{queue="events"} 7');
    });

    it('exposes registry for serialization', () => {
      const metrics = createPlumbusMetrics();
      expect(metrics.registry).toBeDefined();
      expect(typeof metrics.registry.serialize).toBe('function');
    });

    it('uses a shared registry so metrics appear in serialize()', () => {
      const metrics = createPlumbusMetrics();
      metrics.requestTotal.inc();
      metrics.requestDuration.observe(42);
      const output = metrics.registry.serialize();
      expect(output).toContain('plumbus_request_total');
      expect(output).toContain('plumbus_request_duration_ms');
    });

    it('accepts a custom registry', () => {
      const registry = createMetricsRegistry();
      const metrics = createPlumbusMetrics(registry);
      metrics.flowStarted.inc();
      const output = registry.serialize();
      expect(output).toContain('plumbus_flow_started_total');
    });
  });

  describe('StructuredLogger', () => {
    beforeEach(() => {
      vi.spyOn(console, 'info').mockImplementation(() => {});
      vi.spyOn(console, 'warn').mockImplementation(() => {});
      vi.spyOn(console, 'error').mockImplementation(() => {});
    });

    it('outputs JSON to console.info for info level', () => {
      const logger = createStructuredLogger({ component: 'test' });
      logger.info('hello');
      expect(console.info).toHaveBeenCalledTimes(1);
      const output = JSON.parse((console.info as any).mock.calls[0][0]);
      expect(output.level).toBe('info');
      expect(output.message).toBe('hello');
      expect(output.component).toBe('test');
      expect(output.timestamp).toBeDefined();
    });

    it('outputs JSON to console.warn for warn level', () => {
      const logger = createStructuredLogger();
      logger.warn('watch out');
      expect(console.warn).toHaveBeenCalledTimes(1);
      const output = JSON.parse((console.warn as any).mock.calls[0][0]);
      expect(output.level).toBe('warn');
      expect(output.message).toBe('watch out');
    });

    it('outputs JSON to console.error for error level', () => {
      const logger = createStructuredLogger();
      logger.error('something broke');
      expect(console.error).toHaveBeenCalledTimes(1);
      const output = JSON.parse((console.error as any).mock.calls[0][0]);
      expect(output.level).toBe('error');
      expect(output.message).toBe('something broke');
    });

    it('includes metadata in the log entry', () => {
      const logger = createStructuredLogger();
      logger.info('with meta', { requestId: 'abc' });
      const output = JSON.parse((console.info as any).mock.calls[0][0]);
      expect(output.metadata).toEqual({ requestId: 'abc' });
    });

    it('includes correlationId, tenantId, actorId from config', () => {
      const logger = createStructuredLogger({
        correlationId: 'corr-1',
        tenantId: 't-1',
        actorId: 'u-1',
      });
      logger.info('test');
      const output = JSON.parse((console.info as any).mock.calls[0][0]);
      expect(output.correlationId).toBe('corr-1');
      expect(output.tenantId).toBe('t-1');
      expect(output.actorId).toBe('u-1');
    });

    it('respects minLevel — skips info when minLevel is warn', () => {
      const logger = createStructuredLogger({ minLevel: 'warn' });
      logger.info('should be skipped');
      logger.warn('should appear');
      expect(console.info).not.toHaveBeenCalled();
      expect(console.warn).toHaveBeenCalledTimes(1);
    });

    it('respects minLevel — skips warn when minLevel is error', () => {
      const logger = createStructuredLogger({ minLevel: 'error' });
      logger.info('skip');
      logger.warn('skip');
      logger.error('show');
      expect(console.info).not.toHaveBeenCalled();
      expect(console.warn).not.toHaveBeenCalled();
      expect(console.error).toHaveBeenCalledTimes(1);
    });

    it('defaults to info minLevel', () => {
      const logger = createStructuredLogger();
      logger.info('should appear');
      expect(console.info).toHaveBeenCalledTimes(1);
    });
  });

  describe('TraceContext', () => {
    it('creates a root trace context with traceId and spanId', () => {
      const ctx = createTraceContext();
      expect(ctx.traceId).toBeDefined();
      expect(ctx.spanId).toBeDefined();
      expect(ctx.parentSpanId).toBeUndefined();
    });

    it('generates unique trace IDs', () => {
      const id1 = generateTraceId();
      const id2 = generateTraceId();
      expect(id1).not.toBe(id2);
    });

    it('generates unique span IDs', () => {
      const id1 = generateSpanId();
      const id2 = generateSpanId();
      expect(id1).not.toBe(id2);
    });

    it("trace ID starts with 'trace-'", () => {
      expect(generateTraceId()).toMatch(/^trace-/);
    });

    it("span ID starts with 'span-'", () => {
      expect(generateSpanId()).toMatch(/^span-/);
    });

    it('createChildSpan preserves parent traceId', () => {
      const parent = createTraceContext();
      const child = createChildSpan(parent);
      expect(child.traceId).toBe(parent.traceId);
    });

    it('createChildSpan sets parentSpanId to parent spanId', () => {
      const parent = createTraceContext();
      const child = createChildSpan(parent);
      expect(child.parentSpanId).toBe(parent.spanId);
    });

    it('createChildSpan generates a new spanId', () => {
      const parent = createTraceContext();
      const child = createChildSpan(parent);
      expect(child.spanId).not.toBe(parent.spanId);
    });

    it('supports multi-level spans', () => {
      const root = createTraceContext();
      const child = createChildSpan(root);
      const grandchild = createChildSpan(child);
      expect(grandchild.traceId).toBe(root.traceId);
      expect(grandchild.parentSpanId).toBe(child.spanId);
      expect(grandchild.spanId).not.toBe(child.spanId);
    });
  });

  describe('log masking', () => {
    it('redacts maskKeys in structured logger metadata', () => {
      const lines: string[] = [];
      const spy = vi.spyOn(console, 'info').mockImplementation((line: string) => {
        lines.push(line);
      });

      const logger = createStructuredLogger({ maskKeys: ['email', 'token'] });
      logger.info('user login', { email: 'a@b.com', token: 'secret', action: 'login' });

      expect(lines).toHaveLength(1);
      const entry = JSON.parse(lines[0] ?? '{}') as { metadata?: Record<string, unknown> };
      expect(entry.metadata?.email).toBe('***MASKED***');
      expect(entry.metadata?.token).toBe('***MASKED***');
      expect(entry.metadata?.action).toBe('login');
      spy.mockRestore();
    });

    it('withLogMasking wraps an existing logger', () => {
      const calls: Record<string, unknown>[] = [];
      const base = {
        debug: vi.fn(),
        info: (_msg: string, metadata?: Record<string, unknown>) => {
          calls.push(metadata ?? {});
        },
        warn: vi.fn(),
        error: vi.fn(),
      };
      const logger = withLogMasking(base, ['ssn']);
      logger.info('test', { ssn: '123', name: 'Alice' });
      expect(calls[0]?.ssn).toBe('***MASKED***');
      expect(calls[0]?.name).toBe('Alice');
    });

    it('accepts precomputed ReadonlySet<string> in withLogMasking and createStructuredLogger', () => {
      const lines: string[] = [];
      const spy = vi.spyOn(console, 'info').mockImplementation((line: string) => {
        lines.push(line);
      });
      const keySet: ReadonlySet<string> = new Set(['secret', 'email']);

      const structured = createStructuredLogger({ maskKeys: keySet });
      structured.info('msg', { secret: 's', nested: { email: 'a@b.com' }, ok: 1 });
      const parsed = JSON.parse(lines[0] ?? '{}') as { metadata?: Record<string, unknown> };
      expect(parsed.metadata).toEqual({
        secret: '***MASKED***',
        nested: { email: '***MASKED***' },
        ok: 1,
      });

      const base = {
        debug: vi.fn(),
        info: vi.fn(),
        warn: vi.fn(),
        error: vi.fn(),
      };
      expect(withLogMasking(base, new Set<string>())).toBe(base);
      const wrapped = withLogMasking(base, keySet);
      wrapped.info('hi', { secret: 'x', ok: true });
      expect(base.info).toHaveBeenCalledWith('hi', { secret: '***MASKED***', ok: true });
      spy.mockRestore();
    });
  });

  describe('memory bounds', () => {
    it('caps metric label cardinality per metric', () => {
      const registry = createMetricsRegistry({ maxSeriesPerMetric: 3 });
      const c = registry.counter('req_total', 'Requests');
      const h = registry.histogram('req_ms', 'Duration');
      const g = registry.gauge('req_active', 'Active');

      for (let i = 0; i < 10; i++) {
        c.inc({ id: String(i) });
        h.observe(i, { id: String(i) });
        g.set(i, { id: String(i) });
      }
      // Existing series still updates
      c.inc({ id: '0' }, 5);
      expect(c.get({ id: '0' })).toBe(6);
      // Series past cap are dropped
      expect(c.get({ id: '9' })).toBe(0);
      expect(h.getCount({ id: '9' })).toBe(0);
      expect(g.get({ id: '9' })).toBe(0);
    });

    it('caps finished spans in createTracer and clears them on flush() even without an exporter', () => {
      const tracer = createTracer(undefined, undefined, { maxFinishedSpans: 3 });
      for (let i = 0; i < 6; i++) {
        const span = tracer.startSpan(`op-${i}`);
        span.end();
      }
      expect(tracer.getFinishedSpans().map((s) => s.name)).toEqual(['op-3', 'op-4', 'op-5']);

      tracer.flush();
      expect(tracer.getFinishedSpans()).toHaveLength(0);
    });
  });
});
