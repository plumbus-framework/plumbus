import { describe, expect, it, vi } from 'vitest';
import type { AuditService } from '../../types/audit.js';
import { createExplainabilityTracker } from '../explainability.js';

describe('AI Explainability Tracker', () => {
  it('records an invocation and assigns id/timestamp', () => {
    const tracker = createExplainabilityTracker();
    const record = tracker.record({
      operation: 'generate',
      promptName: 'summarize',
      model: 'gpt-4o',
      input: { text: 'hello' },
      output: { summary: 'hi' },
      usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
      latencyMs: 200,
    });

    expect(record.id).toBeDefined();
    expect(record.timestamp).toBeInstanceOf(Date);
    expect(record.promptName).toBe('summarize');
    expect(record.operation).toBe('generate');
  });

  it('retrieves all records', () => {
    const tracker = createExplainabilityTracker();
    tracker.record({ operation: 'generate', input: {}, output: null, latencyMs: 100 });
    tracker.record({ operation: 'extract', input: {}, output: null, latencyMs: 200 });

    expect(tracker.getRecords()).toHaveLength(2);
  });

  it('filters by prompt name', () => {
    const tracker = createExplainabilityTracker();
    tracker.record({
      operation: 'generate',
      promptName: 'a',
      input: {},
      output: null,
      latencyMs: 100,
    });
    tracker.record({
      operation: 'generate',
      promptName: 'b',
      input: {},
      output: null,
      latencyMs: 100,
    });
    tracker.record({
      operation: 'generate',
      promptName: 'a',
      input: {},
      output: null,
      latencyMs: 100,
    });

    expect(tracker.getByPrompt('a')).toHaveLength(2);
    expect(tracker.getByPrompt('b')).toHaveLength(1);
  });

  it('links to audit trail when audit service configured', () => {
    const auditRecord = vi.fn();
    const audit: AuditService = { record: auditRecord };

    const tracker = createExplainabilityTracker({ audit, actor: 'user1' });
    tracker.record({
      operation: 'classify',
      input: { text: 'urgent' },
      output: ['priority'],
      usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
      validation: { passed: true, attempts: 1 },
      latencyMs: 150,
    });

    expect(auditRecord).toHaveBeenCalledTimes(1);
    expect(auditRecord).toHaveBeenCalledWith(
      'ai.classify',
      expect.objectContaining({
        actor: 'user1',
        outcome: 'success',
      }),
    );
  });

  it('records failure outcome for failed validation', () => {
    const auditRecord = vi.fn();
    const audit: AuditService = { record: auditRecord };

    const tracker = createExplainabilityTracker({ audit });
    tracker.record({
      operation: 'extract',
      input: {},
      output: null,
      validation: { passed: false, attempts: 3, errors: ['schema mismatch'] },
      latencyMs: 500,
    });

    expect(auditRecord).toHaveBeenCalledWith(
      'ai.extract',
      expect.objectContaining({ outcome: 'failure' }),
    );
  });

  it('includes retrieval source count in audit metadata', () => {
    const auditRecord = vi.fn();
    const audit: AuditService = { record: auditRecord };

    const tracker = createExplainabilityTracker({ audit });
    tracker.record({
      operation: 'generate',
      input: {},
      output: 'answer',
      retrievalSources: [
        { content: 'doc1', source: 'file1', score: 0.9 },
        { content: 'doc2', source: 'file2', score: 0.8 },
      ],
      latencyMs: 300,
    });

    expect(auditRecord).toHaveBeenCalledWith(
      'ai.generate',
      expect.objectContaining({ retrievalSourceCount: 2 }),
    );
  });

  it('bounds retained records via ring buffer and supports clear()', () => {
    const tracker = createExplainabilityTracker({ maxRecords: 3 });
    for (let i = 0; i < 5; i++) {
      tracker.record({
        operation: 'generate',
        promptName: `p-${i}`,
        input: { i },
        output: i,
        latencyMs: 10,
      });
    }

    const records = tracker.getRecords();
    expect(records.map((r) => r.promptName)).toEqual(['p-2', 'p-3', 'p-4']);
    expect(tracker.getByPrompt('p-0')).toHaveLength(0);
    expect(tracker.getByPrompt('p-4')).toHaveLength(1);

    tracker.clear();
    expect(tracker.getRecords()).toHaveLength(0);
  });

  it('swallows async audit record rejections without unhandled rejections', async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (err: unknown) => unhandled.push(err);
    process.on('unhandledRejection', onUnhandled);
    try {
      const tracker = createExplainabilityTracker({
        audit: { record: vi.fn().mockRejectedValue(new Error('audit down')) },
      });
      tracker.record({ operation: 'generate', input: {}, output: null, latencyMs: 5 });
      await new Promise((r) => setTimeout(r, 10));
      expect(unhandled).toHaveLength(0);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });

  it('snapshots recorded invocations so post-record caller mutations do not alter stored entries', () => {
    const tracker = createExplainabilityTracker();
    const nestedMeta = { tag: 'original', items: ['a', 'b'] };
    const helper = () => 'ok';
    const input: Record<string, unknown> = { meta: nestedMeta, helper };
    input.self = input;
    const output = { answer: { text: 'initial' } };
    const retrievalSources = [{ content: 'doc1', source: 's1', score: 0.9, metadata: { k: 'v1' } }];
    const securityWarnings = ['warn-1'];

    tracker.record({
      operation: 'generate',
      promptName: 'snapshot-test',
      input,
      output,
      retrievalSources,
      securityWarnings,
      latencyMs: 12,
    });

    // Mutate every caller-owned structure after recording
    nestedMeta.tag = 'mutated';
    nestedMeta.items.push('c');
    output.answer.text = 'tampered';
    if (retrievalSources[0]?.metadata) {
      retrievalSources[0].metadata.k = 'tampered';
    }
    securityWarnings.push('warn-2');

    const stored = tracker.getRecords()[0];
    expect(stored).toBeDefined();
    expect((stored?.input.meta as typeof nestedMeta).tag).toBe('original');
    expect((stored?.input.meta as typeof nestedMeta).items).toEqual(['a', 'b']);
    expect(stored?.input.helper).toBe(helper);
    expect(stored?.input.self).toBe(stored?.input);
    expect((stored?.output as typeof output).answer.text).toBe('initial');
    expect(stored?.retrievalSources?.[0]?.metadata?.k).toBe('v1');
    expect(stored?.securityWarnings).toEqual(['warn-1']);
  });

  it('caps recursion depth at deep chains (depth 3,000) without throwing RangeError', () => {
    const tracker = createExplainabilityTracker();
    const root: Record<string, unknown> = {};
    let current = root;
    for (let i = 0; i < 3_000; i++) {
      const next: Record<string, unknown> = {};
      current.child = next;
      current = next;
    }
    current.leaf = 'deep';

    const record = tracker.record({
      operation: 'generate',
      input: root,
      output: root,
      latencyMs: 1,
    });

    let cursor: unknown = record.input;
    let steps = 0;
    while (cursor && typeof cursor === 'object' && 'child' in cursor) {
      cursor = (cursor as Record<string, unknown>).child;
      steps++;
    }
    expect(cursor).toBe('[max depth]');
    expect(steps).toBeGreaterThan(0);
    expect(steps).toBeLessThan(3_000);
  });

  it('never throws on throwing getters or hostile proxies during snapshotting', () => {
    const tracker = createExplainabilityTracker();
    const withThrowingGetter: Record<string, unknown> = {
      ok: 'preserved',
      get boom() {
        throw new Error('getter exploded');
      },
    };
    const hostileProxy = new Proxy(
      {},
      {
        ownKeys() {
          throw new Error('proxy ownKeys exploded');
        },
      },
    );

    const record = tracker.record({
      operation: 'generate',
      input: withThrowingGetter,
      output: hostileProxy,
      latencyMs: 2,
    });

    expect(record.input.ok).toBe('preserved');
    expect(record.input.boom).toBe('[uncloneable]');
    expect(record.output).toBe('[uncloneable]');
  });

  it('preserves own __proto__ properties without prototype mutation, and captures Error and URL cleanly', () => {
    const tracker = createExplainabilityTracker();
    const protoInput = JSON.parse('{"__proto__":{"polluted":true},"safe":1}') as Record<
      string,
      unknown
    >;
    const err = new TypeError('bad field');
    const url = new URL('https://example.com/docs?q=1#top');

    const record = tracker.record({
      operation: 'generate',
      input: {
        parsed: protoInput,
        err,
        url,
      },
      output: { err, url },
      latencyMs: 3,
    });

    const parsedCopy = record.input.parsed as Record<string, unknown>;
    expect(Object.hasOwn(parsedCopy, '__proto__')).toBe(true);
    expect(Object.getOwnPropertyDescriptor(parsedCopy, '__proto__')?.value).toEqual({
      polluted: true,
    });
    expect(Object.getPrototypeOf(parsedCopy)).toBe(Object.prototype);
    expect(parsedCopy.safe).toBe(1);
    expect(({} as { polluted?: boolean }).polluted).toBeUndefined();

    expect(record.input.err).toEqual({ name: 'TypeError', message: 'bad field' });
    expect(record.input.url).toBe('https://example.com/docs?q=1#top');
    expect(record.output).toEqual({
      err: { name: 'TypeError', message: 'bad field' },
      url: 'https://example.com/docs?q=1#top',
    });
  });
});
