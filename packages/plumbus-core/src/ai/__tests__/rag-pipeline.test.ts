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

  it('keeps chunk norms aligned after deleteByDocumentId and supports large top-K (>64) & edge cases', async () => {
    const store = createInMemoryVectorStore();
    const batch = Array.from({ length: 120 }, (_, i) => {
      const angle = (i / 120) * (Math.PI / 2);
      return {
        id: `c-${i}`,
        documentId: i % 3 === 0 ? 'doc-remove' : `doc-keep-${i}`,
        content: `chunk ${i}`,
        chunkIndex: i,
        embedding: [Math.cos(angle), Math.sin(angle)],
      };
    });
    await store.insert(batch);
    await store.deleteByDocumentId('doc-remove');

    // Exercises the >64 min-heap path and verifies remaining chunk norms stayed aligned
    const results = await store.search([1, 0], { limit: 70, minScore: 0 });
    expect(results).toHaveLength(70);
    expect(results.every((r) => r.documentId !== 'doc-remove')).toBe(true);
    for (let i = 1; i < results.length; i++) {
      expect(results[i - 1]?.score).toBeGreaterThanOrEqual(results[i]?.score ?? 0);
    }
    // Exact cosine similarity for first surviving index i=1
    const expectedFirst = Math.cos((1 / 120) * (Math.PI / 2));
    expect(results[0]?.id).toBe('c-1');
    expect(results[0]?.score).toBeCloseTo(expectedFirst, 12);

    // Zero-vector query & mismatched dimension & limit=0 edge cases
    expect(await store.search([1, 0], { limit: 0, minScore: 0 })).toEqual([]);
    const zeroResults = await store.search([0, 0], { limit: 5, minScore: 0 });
    expect(zeroResults).toHaveLength(5);
    expect(zeroResults.every((r) => r.score === 0)).toBe(true);
    expect(await store.search([0, 0], { limit: 5, minScore: 0.1 })).toEqual([]);

    await store.insert([
      { id: 'c-short', documentId: 'doc-short', content: 'short', chunkIndex: 0, embedding: [1] },
    ]);
    const mismatched = await store.search([1, 0], { limit: 5, minScore: 0.99999 });
    expect(mismatched[0]?.id).toBe('c-short');
    expect(mismatched[0]?.score).toBeCloseTo(1, 12);
  });
});
