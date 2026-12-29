import { describe, expect, it, vi } from 'vitest';
import { createInMemoryVectorStore, createRAGPipeline } from '../rag/pipeline.js';
import { createMockProvider } from './provider.test.js';

describe('RAG Pipeline', () => {
  function setup() {
    const provider = createMockProvider({
      embed: vi.fn(async (req) => ({
        embeddings: req.texts.map(() => [0.1, 0.2, 0.3]),
        model: 'mock-embed',
        usage: { totalTokens: req.texts.length * 5 },
        cost: 0,
      })),
    });
    const vectorStore = createInMemoryVectorStore();
    const pipeline = createRAGPipeline({ provider, vectorStore });
    return { provider, vectorStore, pipeline };
  }

  describe('ingest', () => {
    it('chunks and stores a document', async () => {
      const { pipeline, provider } = setup();
      const result = await pipeline.ingest({
        documentId: 'doc-1',
        content: 'Hello world. This is a test document.',
        source: 'test.txt',
        tenantId: 't1',
      });

      expect(result.documentId).toBe('doc-1');
      expect(result.chunkCount).toBeGreaterThanOrEqual(1);
      expect(provider.embed).toHaveBeenCalled();
    });

    it('creates multiple chunks for long documents', async () => {
      const { pipeline } = setup();
      const result = await pipeline.ingest({
        documentId: 'doc-2',
        content: 'A'.repeat(3000),
        source: 'big.txt',
      });

      expect(result.chunkCount).toBeGreaterThan(1);
    });
  });

  describe('retrieve', () => {
    it('retrieves documents based on query', async () => {
      const { pipeline } = setup();
      await pipeline.ingest({
        documentId: 'doc-1',
        content: 'TypeScript is a typed superset of JavaScript.',
        source: 'ts.md',
        tenantId: 't1',
      });

      const results = await pipeline.retrieve({
        query: 'What is TypeScript?',
        tenantId: 't1',
      });

      expect(results.length).toBeGreaterThanOrEqual(1);
      expect(results[0]?.content).toContain('TypeScript');
      expect(results[0]?.source).toBe('ts.md');
      expect(typeof results[0]?.score).toBe('number');
    });

    it('isolates results by tenant', async () => {
      const { pipeline } = setup();
      await pipeline.ingest({
        documentId: 'doc-t1',
        content: 'Tenant 1 doc',
        source: 't1.md',
        tenantId: 't1',
      });
      await pipeline.ingest({
        documentId: 'doc-t2',
        content: 'Tenant 2 doc',
        source: 't2.md',
        tenantId: 't2',
      });

      const results = await pipeline.retrieve({
        query: 'doc',
        tenantId: 't1',
      });

      expect(results.every((r) => r.metadata?.documentId !== 'doc-t2')).toBe(true);
    });
  });

  describe('onEmbeddingCost callback', () => {
    it('fires once per provider.embed call with operation/model/totalTokens/cost', async () => {
      const onEmbeddingCost = vi.fn();
      const provider = createMockProvider({
        embed: vi.fn(async (req) => ({
          embeddings: req.texts.map(() => [0.1, 0.2, 0.3]),
          model: 'mock-embed',
          usage: { totalTokens: req.texts.length * 5 },
          cost: req.texts.length * 0.00001,
        })),
      });
      const pipeline = createRAGPipeline({
        provider,
        vectorStore: createInMemoryVectorStore(),
        onEmbeddingCost,
      });

      await pipeline.ingest({
        documentId: 'doc-cost',
        content: 'A document for cost tracking.',
        source: 'cost.md',
        tenantId: 't1',
      });
      await pipeline.retrieve({ query: 'document', tenantId: 't1' });

      const ingestCalls = onEmbeddingCost.mock.calls.filter(
        ([info]) => info.operation === 'ingest',
      );
      const retrieveCalls = onEmbeddingCost.mock.calls.filter(
        ([info]) => info.operation === 'retrieve',
      );
      expect(ingestCalls.length).toBeGreaterThanOrEqual(1);
      expect(retrieveCalls).toHaveLength(1);

      const retrieveInfo = retrieveCalls[0]?.[0];
      expect(retrieveInfo).toMatchObject({
        operation: 'retrieve',
        model: 'mock-embed',
        totalTokens: 5,
        cost: 0.00001,
      });
    });

    it('is omittable — pipeline works without the callback', async () => {
      const { pipeline } = setup();
      await expect(
        pipeline.ingest({
          documentId: 'd',
          content: 'no callback',
          source: 's',
          tenantId: 't',
        }),
      ).resolves.toBeDefined();
    });
  });

  describe('deleteDocument', () => {
    it('removes all chunks for a document', async () => {
      const { pipeline } = setup();
      await pipeline.ingest({
        documentId: 'doc-del',
        content: 'To be deleted',
        source: 'del.md',
      });

      await pipeline.deleteDocument('doc-del');

      const results = await pipeline.retrieve({ query: 'deleted' });
      const hasDeleted = results.some((r) => r.metadata?.documentId === 'doc-del');
      expect(hasDeleted).toBe(false);
    });
  });
});

describe('In-Memory Vector Store', () => {
  it('computes cosine similarity correctly', async () => {
    const store = createInMemoryVectorStore();
    await store.insert([
      {
        id: '1',
        documentId: 'd1',
        content: 'similar',
        chunkIndex: 0,
        embedding: [1, 0, 0],
      },
      {
        id: '2',
        documentId: 'd2',
        content: 'different',
        chunkIndex: 0,
        embedding: [0, 1, 0],
      },
    ]);

    const results = await store.search([1, 0, 0], { limit: 10, minScore: 0 });

    expect(results[0]?.content).toBe('similar');
    expect(results[0]?.score).toBeCloseTo(1.0);
    expect(results[1]?.score).toBeCloseTo(0.0);
  });

  it('filters by minScore', async () => {
    const store = createInMemoryVectorStore();
    await store.insert([
      { id: '1', documentId: 'd1', content: 'a', chunkIndex: 0, embedding: [1, 0] },
      { id: '2', documentId: 'd2', content: 'b', chunkIndex: 0, embedding: [0, 1] },
    ]);

    const results = await store.search([1, 0], { limit: 10, minScore: 0.5 });
    expect(results).toHaveLength(1);
  });

  it('inserts embeddings per batch during ingest and forwards abort signal on retrieve', async () => {
    const insertSizes: number[] = [];
    const seenSignals: (AbortSignal | undefined)[] = [];
    const provider = {
      name: 'mock',
      complete: async () => {
        throw new Error('not used');
      },
      async *stream() {
        yield { type: 'done' as const };
      },
      async embed(req: { texts: string[]; signal?: AbortSignal }) {
        seenSignals.push(req.signal);
        return {
          embeddings: req.texts.map(() => [1, 0]),
          model: 'mock-embed',
          usage: { totalTokens: req.texts.length },
        };
      },
    };
    const vectorStore = {
      async insert(chunks: { id: string }[]) {
        insertSizes.push(chunks.length);
      },
      async search() {
        return [];
      },
      async deleteByDocumentId() {},
    };

    // Default: batches embeddings but inserts atomically once after all batches succeed
    const atomicPipeline = createRAGPipeline({
      provider,
      vectorStore,
      chunkConfig: { maxChunkSize: 10, overlap: 0 },
      embeddingBatchSize: 2,
    });
    const atomicResult = await atomicPipeline.ingest({
      documentId: 'doc-atomic',
      content: 'aaaaaaaaaa bbbbbbbbbb cccccccccc dddddddddd eeeeeeeeee',
      source: 'test',
    });
    expect(atomicResult.chunkCount).toBeGreaterThan(2);
    expect(insertSizes).toEqual([atomicResult.chunkCount]);

    // Opt-in streaming: inserts each embedding batch incrementally
    insertSizes.length = 0;
    const streamingPipeline = createRAGPipeline({
      provider,
      vectorStore,
      chunkConfig: { maxChunkSize: 10, overlap: 0 },
      embeddingBatchSize: 2,
      insertPerBatch: true,
    });

    const result = await streamingPipeline.ingest({
      documentId: 'doc-batched',
      content: 'aaaaaaaaaa bbbbbbbbbb cccccccccc dddddddddd eeeeeeeeee',
      source: 'test',
    });
    expect(result.chunkCount).toBeGreaterThan(2);
    expect(insertSizes.length).toBeGreaterThan(1);
    expect(Math.max(...insertSizes)).toBeLessThanOrEqual(2);

    const controller = new AbortController();
    await atomicPipeline.retrieve({ query: 'find me', signal: controller.signal });
    expect(seenSignals.at(-1)).toBe(controller.signal);
  });
});

describe('RAG Pipeline bounded concurrent embedding batches', () => {
  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

  it('bounds concurrency and preserves exact deterministic chunk order even when batches finish out of order', async () => {
    let inFlight = 0;
    let maxInFlight = 0;
    let callIdx = 0;
    const provider = {
      name: 'mock',
      complete: async () => {
        throw new Error('unused');
      },
      async *stream() {
        yield { type: 'done' as const };
      },
      async embed(req: { texts: string[] }) {
        const myIdx = callIdx++;
        inFlight++;
        if (inFlight > maxInFlight) maxInFlight = inFlight;
        // Reverse delay so later batches finish BEFORE earlier batches
        await sleep(Math.max(1, (10 - myIdx) * 4));
        inFlight--;
        return {
          embeddings: req.texts.map((t) => [t.charCodeAt(0), myIdx]),
          model: 'mock-embed',
          usage: { totalTokens: req.texts.length },
        };
      },
    };
    const insertedBatches: Array<Array<{ chunkIndex: number; content: string }>> = [];
    const vectorStore = {
      async insert(chunks: Array<{ chunkIndex: number; content: string }>) {
        insertedBatches.push(chunks);
      },
      async search() {
        return [];
      },
      async deleteByDocumentId() {},
    };

    // 10 chunks of 10 chars each, batchSize=1 -> 10 batches
    const content = Array.from({ length: 10 }, (_, i) =>
      String.fromCharCode(65 + i).repeat(10),
    ).join('');

    const pipeline = createRAGPipeline({
      provider,
      vectorStore,
      chunkConfig: { strategy: 'fixed', maxChunkSize: 10, overlap: 0 },
      embeddingBatchSize: 1,
      embedConcurrency: 4,
    });

    const res = await pipeline.ingest({
      documentId: 'doc-concurrent',
      content,
      source: 'test.txt',
    });

    expect(res.chunkCount).toBe(10);
    expect(maxInFlight).toBe(4);
    expect(insertedBatches).toHaveLength(1);
    const allChunks = insertedBatches[0] ?? [];
    expect(allChunks.map((c) => c.chunkIndex)).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8, 9]);
    expect(allChunks.map((c) => c.content[0])).toEqual([
      'A',
      'B',
      'C',
      'D',
      'E',
      'F',
      'G',
      'H',
      'I',
      'J',
    ]);
  });

  it('preserves ordered, non-overlapping inserts with insertPerBatch: true under concurrency', async () => {
    let callIdx = 0;
    let activeInserts = 0;
    let maxActiveInserts = 0;
    const provider = {
      name: 'mock',
      complete: async () => {
        throw new Error('unused');
      },
      async *stream() {
        yield { type: 'done' as const };
      },
      async embed(req: { texts: string[] }) {
        const myIdx = callIdx++;
        await sleep(Math.max(1, (8 - myIdx) * 4));
        return {
          embeddings: req.texts.map(() => [myIdx]),
          model: 'mock-embed',
          usage: { totalTokens: req.texts.length },
        };
      },
    };
    const seenChunkIndices: number[] = [];
    const vectorStore = {
      async insert(chunks: Array<{ chunkIndex: number }>) {
        activeInserts++;
        if (activeInserts > maxActiveInserts) maxActiveInserts = activeInserts;
        await sleep(2);
        for (const c of chunks) seenChunkIndices.push(c.chunkIndex);
        activeInserts--;
      },
      async search() {
        return [];
      },
      async deleteByDocumentId() {},
    };

    const content = 'x'.repeat(80);
    const pipeline = createRAGPipeline({
      provider,
      vectorStore,
      chunkConfig: { strategy: 'fixed', maxChunkSize: 10, overlap: 0 },
      embeddingBatchSize: 1,
      embedConcurrency: 4,
      insertPerBatch: true,
    });

    const res = await pipeline.ingest({ documentId: 'doc-stream', content, source: 's.txt' });
    expect(res.chunkCount).toBe(8);
    expect(maxActiveInserts).toBe(1);
    expect(seenChunkIndices).toEqual([0, 1, 2, 3, 4, 5, 6, 7]);
  });

  it('supports embedConcurrency: 1 and clamps non-positive values to 1', async () => {
    let inFlight = 0;
    let maxInFlight = 0;
    const provider = {
      name: 'mock',
      complete: async () => {
        throw new Error('unused');
      },
      async *stream() {
        yield { type: 'done' as const };
      },
      async embed(req: { texts: string[] }) {
        inFlight++;
        if (inFlight > maxInFlight) maxInFlight = inFlight;
        await sleep(5);
        inFlight--;
        return {
          embeddings: req.texts.map(() => [1]),
          model: 'mock-embed',
          usage: { totalTokens: req.texts.length },
        };
      },
    };

    for (const conc of [1, 0, -3]) {
      maxInFlight = 0;
      const pipeline = createRAGPipeline({
        provider,
        vectorStore: createInMemoryVectorStore(),
        chunkConfig: { strategy: 'fixed', maxChunkSize: 10, overlap: 0 },
        embeddingBatchSize: 1,
        embedConcurrency: conc,
      });
      const res = await pipeline.ingest({
        documentId: `doc-${conc}`,
        content: 'x'.repeat(40),
        source: 's.txt',
      });
      expect(res.chunkCount).toBe(4);
      expect(maxInFlight).toBe(1);
    }
  });

  it('halts scheduling on mid-ingest embed failure, drains in-flight promises with zero unhandled rejections, and writes zero chunks atomically', async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason);
    };
    process.on('unhandledRejection', onUnhandled);

    let inFlight = 0;
    let startedBatches = 0;
    const insertSpy = vi.fn(async () => {});
    const provider = {
      name: 'mock',
      complete: async () => {
        throw new Error('unused');
      },
      async *stream() {
        yield { type: 'done' as const };
      },
      async embed(req: { texts: string[] }) {
        const idx = startedBatches++;
        inFlight++;
        try {
          if (idx === 1) {
            await sleep(5);
            throw new Error('embed batch 1 boom');
          }
          if (idx === 2) {
            await sleep(15);
            throw new Error('embed batch 2 secondary boom');
          }
          await sleep(25);
          return {
            embeddings: req.texts.map(() => [1, 0]),
            model: 'mock-embed',
            usage: { totalTokens: req.texts.length },
          };
        } finally {
          inFlight--;
        }
      },
    };

    try {
      const pipeline = createRAGPipeline({
        provider,
        vectorStore: {
          insert: insertSpy,
          search: async () => [],
          deleteByDocumentId: async () => {},
        },
        chunkConfig: { strategy: 'fixed', maxChunkSize: 10, overlap: 0 },
        embeddingBatchSize: 1,
        embedConcurrency: 4,
      });

      // 12 batches total; concurrency=4 means batches 0..3 start, batch 1 fails fast,
      // batch 2 also fails while draining, batches 4..11 must NEVER start.
      await expect(
        pipeline.ingest({
          documentId: 'doc-fail',
          content: 'x'.repeat(120),
          source: 'fail.txt',
        }),
      ).rejects.toThrow('embed batch 1 boom');

      // Every in-flight promise must have finished draining BEFORE ingest() rejected
      expect(inFlight).toBe(0);
      // Scheduling halted — never started remaining batches
      expect(startedBatches).toBeLessThanOrEqual(4);
      // Atomic ingest wrote nothing on failure
      expect(insertSpy).not.toHaveBeenCalled();

      // Give microtask/timer queue a tick to confirm zero unhandled rejections
      await sleep(30);
      expect(unhandled).toEqual([]);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });
});
