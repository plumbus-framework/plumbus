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

  it('drops NaN scores from overflowing finite embeddings on both linear top-K and min-heap paths', async () => {
    const store = createInMemoryVectorStore();
    const normalChunks = Array.from({ length: 70 }, (_, i) => ({
      id: `ok-${i}`,
      documentId: `doc-ok-${i}`,
      content: `normal ${i}`,
      chunkIndex: i,
      embedding: [1, 0],
    }));
    await store.insert([
      {
        id: 'overflow-1',
        documentId: 'doc-overflow',
        content: 'overflow',
        chunkIndex: 0,
        embedding: [1e200, 1e200],
      },
      ...normalChunks,
    ]);

    // Overflowing query vs overflowing chunk produces Infinity / Infinity = NaN -> dropped,
    // while normal chunks with finite dot / Infinity = 0 remain valid on both paths.
    const smallK = await store.search([1e200, 1e200], { limit: 10, minScore: -Infinity });
    expect(smallK).toHaveLength(10);
    expect(smallK.every((r) => r.id !== 'overflow-1' && Number.isFinite(r.score))).toBe(true);

    const heapK = await store.search([1e200, 1e200], { limit: 75, minScore: -Infinity });
    expect(heapK).toHaveLength(70);
    expect(heapK.every((r) => r.id !== 'overflow-1' && Number.isFinite(r.score))).toBe(true);

    // Store with only overflowing chunks returns [] on both paths even at minScore: -Infinity
    const overflowOnlyStore = createInMemoryVectorStore();
    await overflowOnlyStore.insert(
      Array.from({ length: 70 }, (_, i) => ({
        id: `ov-${i}`,
        documentId: `doc-ov-${i}`,
        content: `overflow ${i}`,
        chunkIndex: i,
        embedding: [1e200, 1e200],
      })),
    );
    expect(
      await overflowOnlyStore.search([1e200, 1e200], { limit: 10, minScore: -Infinity }),
    ).toEqual([]);
    expect(
      await overflowOnlyStore.search([1e200, 1e200], { limit: 70, minScore: -Infinity }),
    ).toEqual([]);
  });

  it('excludes zero-vs-overflowing vectors (NaN score) on both linear and min-heap paths', async () => {
    // [0] vs [1e200] -> denom = 0 * Infinity = NaN -> excluded on both paths
    const overflowStore = createInMemoryVectorStore();
    await overflowStore.insert(
      Array.from({ length: 70 }, (_, i) => ({
        id: `ov-${i}`,
        documentId: `doc-ov-${i}`,
        content: `overflow ${i}`,
        chunkIndex: i,
        embedding: [1e200],
      })),
    );
    expect(await overflowStore.search([0], { limit: 1, minScore: -Infinity })).toEqual([]);
    expect(await overflowStore.search([0], { limit: 65, minScore: -Infinity })).toEqual([]);

    // [1e200] vs [0] -> denom = Infinity * 0 = NaN -> excluded on both paths
    const zeroStore = createInMemoryVectorStore();
    await zeroStore.insert(
      Array.from({ length: 70 }, (_, i) => ({
        id: `z-${i}`,
        documentId: `doc-z-${i}`,
        content: `zero ${i}`,
        chunkIndex: i,
        embedding: [0],
      })),
    );
    expect(await zeroStore.search([1e200], { limit: 1, minScore: -Infinity })).toEqual([]);
    expect(await zeroStore.search([1e200], { limit: 65, minScore: -Infinity })).toEqual([]);
  });

  it('matches origin/main semantics for unequal-length vectors with trailing non-finite coordinates on both linear and min-heap paths', async () => {
    // Case 1: query longer than stored embedding with non-finite trailing coordinate -> excluded
    const shortStore = createInMemoryVectorStore();
    await shortStore.insert(
      Array.from({ length: 70 }, (_, i) => ({
        id: `short-${i}`,
        documentId: `doc-short-${i}`,
        content: `short ${i}`,
        chunkIndex: i,
        embedding: [1],
      })),
    );

    for (const trailing of [Infinity, -Infinity, Number.NaN]) {
      expect(await shortStore.search([1, trailing], { limit: 10, minScore: -Infinity })).toEqual(
        [],
      );
      expect(await shortStore.search([1, trailing], { limit: 70, minScore: -Infinity })).toEqual(
        [],
      );
    }

    // Zero overlap with non-finite trailing coordinate in query -> excluded
    const shortZeroStore = createInMemoryVectorStore();
    await shortZeroStore.insert([
      { id: 'sz-0', documentId: 'doc-sz', content: 'sz', chunkIndex: 0, embedding: [0] },
    ]);
    expect(await shortZeroStore.search([0, Infinity], { limit: 5, minScore: -Infinity })).toEqual(
      [],
    );
    expect(await shortZeroStore.search([0, Infinity], { limit: 70, minScore: -Infinity })).toEqual(
      [],
    );

    // Case 2: stored embedding longer than query with non-finite trailing coordinate ->
    // origin/main loops only over query.length, so trailing stored coordinates are ignored
    const longStore = createInMemoryVectorStore();
    await longStore.insert([
      {
        id: 'trail-pos-inf',
        documentId: 'doc-inf',
        content: 'pos inf',
        chunkIndex: 0,
        embedding: [1, Infinity],
      },
      {
        id: 'trail-neg-inf',
        documentId: 'doc-ninf',
        content: 'neg inf',
        chunkIndex: 0,
        embedding: [1, -Infinity],
      },
      {
        id: 'trail-nan',
        documentId: 'doc-nan',
        content: 'nan',
        chunkIndex: 0,
        embedding: [1, Number.NaN],
      },
    ]);

    const smallK = await longStore.search([1], { limit: 10, minScore: -Infinity });
    expect(smallK.map((r) => r.id)).toEqual(['trail-pos-inf', 'trail-neg-inf', 'trail-nan']);
    expect(smallK.every((r) => r.score === 1)).toBe(true);

    const heapK = await longStore.search([1], { limit: 75, minScore: -Infinity });
    expect(heapK.map((r) => r.id)).toEqual(['trail-pos-inf', 'trail-neg-inf', 'trail-nan']);
    expect(heapK.every((r) => r.score === 1)).toBe(true);

    // Zero overlap with non-finite trailing coordinate in stored embedding -> score 0
    const longZeroStore = createInMemoryVectorStore();
    await longZeroStore.insert([
      {
        id: 'lz-0',
        documentId: 'doc-lz',
        content: 'lz',
        chunkIndex: 0,
        embedding: [0, Infinity],
      },
    ]);
    const zeroSmall = await longZeroStore.search([0], { limit: 5, minScore: -Infinity });
    expect(zeroSmall).toHaveLength(1);
    expect(zeroSmall[0]?.score).toBe(0);
    const zeroHeap = await longZeroStore.search([0], { limit: 70, minScore: -Infinity });
    expect(zeroHeap).toHaveLength(1);
    expect(zeroHeap[0]?.score).toBe(0);
  });

  it('truncates positive fractional limits and returns [] for non-positive or NaN limits', async () => {
    const store = createInMemoryVectorStore();
    await store.insert([
      { id: 'a', documentId: 'd1', content: 'a', chunkIndex: 0, embedding: [1, 0] },
      { id: 'b', documentId: 'd2', content: 'b', chunkIndex: 0, embedding: [0.8, 0.6] },
    ]);

    expect(await store.search([1, 0], { limit: 0.5, minScore: 0 })).toEqual([]);
    expect(await store.search([1, 0], { limit: -1, minScore: 0 })).toEqual([]);
    const one = await store.search([1, 0], { limit: 1.5, minScore: 0 });
    expect(one).toHaveLength(1);
    expect(one[0]?.id).toBe('a');
    expect(await store.search([1, 0], { limit: Number.NaN, minScore: 0 })).toEqual([]);
  });

  it('snapshots stored embeddings on insert and clones embeddings on search results', async () => {
    const store = createInMemoryVectorStore();
    const originalEmbedding = [1, 0];
    await store.insert([
      {
        id: 'iso-1',
        documentId: 'doc-iso',
        content: 'isolated',
        chunkIndex: 0,
        embedding: originalEmbedding,
      },
    ]);

    // Mutate caller's input embedding after insert
    originalEmbedding[0] = 0;
    originalEmbedding[1] = 1;

    const firstSearch = await store.search([1, 0], { limit: 5, minScore: 0.9 });
    expect(firstSearch).toHaveLength(1);
    expect(firstSearch[0]?.embedding).toEqual([1, 0]);
    expect(firstSearch[0]?.score).toBeCloseTo(1, 12);

    // Mutate returned search result's embedding
    if (firstSearch[0]) {
      firstSearch[0].embedding[0] = 0;
      firstSearch[0].embedding[1] = 1;
    }

    const secondSearch = await store.search([1, 0], { limit: 5, minScore: 0.9 });
    expect(secondSearch).toHaveLength(1);
    expect(secondSearch[0]?.embedding).toEqual([1, 0]);
    expect(secondSearch[0]?.score).toBeCloseTo(1, 12);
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

  it('defaults embedConcurrency to 1 when omitted', async () => {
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
        maxInFlight = Math.max(maxInFlight, inFlight);
        await sleep(5);
        inFlight--;
        return {
          embeddings: req.texts.map(() => [1]),
          model: 'mock-embed',
          usage: { totalTokens: req.texts.length },
        };
      },
    };
    const pipeline = createRAGPipeline({
      provider,
      vectorStore: createInMemoryVectorStore(),
      chunkConfig: { strategy: 'fixed', maxChunkSize: 10, overlap: 0 },
      embeddingBatchSize: 1,
    });
    const res = await pipeline.ingest({
      documentId: 'doc-default-seq',
      content: 'x'.repeat(40),
      source: 's.txt',
    });
    expect(res.chunkCount).toBe(4);
    expect(maxInFlight).toBe(1);
  });

  it('bounds streaming memory with insertPerBatch: true when batch 0 stalls', async () => {
    let callIdx = 0;
    let embeddedNotYetInserted = 0;
    let maxBuffered = 0;
    let releaseFirst!: () => void;
    const firstBlocked = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });

    const provider = {
      name: 'mock',
      complete: async () => {
        throw new Error('unused');
      },
      async *stream() {
        yield { type: 'done' as const };
      },
      async embed(req: { texts: string[] }) {
        const idx = callIdx++;
        if (idx === 0) {
          await firstBlocked;
        } else {
          await sleep(1);
        }
        embeddedNotYetInserted++;
        maxBuffered = Math.max(maxBuffered, embeddedNotYetInserted);
        return {
          embeddings: req.texts.map(() => [idx]),
          model: 'mock-embed',
          usage: { totalTokens: req.texts.length },
        };
      },
    };

    const insertedOrder: number[] = [];
    const vectorStore = {
      async insert(chunks: Array<{ chunkIndex: number }>) {
        embeddedNotYetInserted -= 1;
        for (const c of chunks) insertedOrder.push(c.chunkIndex);
      },
      async search() {
        return [];
      },
      async deleteByDocumentId() {},
    };

    const pipeline = createRAGPipeline({
      provider,
      vectorStore,
      chunkConfig: { strategy: 'fixed', maxChunkSize: 10, overlap: 0 },
      embeddingBatchSize: 1,
      embedConcurrency: 4,
      insertPerBatch: true,
    });

    const ingestPromise = pipeline.ingest({
      documentId: 'doc-window',
      content: 'x'.repeat(200), // 20 batches
      source: 's.txt',
    });

    // Give fast workers time to finish batches 1..3 while batch 0 is blocked
    await sleep(30);
    // Sliding window must prevent batches 4..19 from starting while batch 0 is pending
    expect(callIdx).toBe(4);
    expect(maxBuffered).toBeLessThanOrEqual(4);

    releaseFirst();
    const res = await ingestPromise;
    expect(res.chunkCount).toBe(20);
    expect(maxBuffered).toBeLessThanOrEqual(4);
    expect(insertedOrder).toEqual(Array.from({ length: 20 }, (_, i) => i));
  });

  it('aborts sibling embed requests on first failure or throwing onEmbeddingCost, rejects pre-aborted signals before calling embed, and serializes onEmbeddingCost', async () => {
    // 1. Pre-aborted signal must reject immediately with zero provider.embed calls
    const preAborted = new AbortController();
    preAborted.abort(new Error('already cancelled'));
    const embedSpy = vi.fn();
    const insertSpy = vi.fn();
    const prePipeline = createRAGPipeline({
      provider: {
        name: 'mock',
        complete: async () => {
          throw new Error('unused');
        },
        async *stream() {
          yield { type: 'done' as const };
        },
        embed: embedSpy,
      },
      vectorStore: {
        insert: insertSpy,
        search: async () => [],
        deleteByDocumentId: async () => {},
      },
      chunkConfig: { strategy: 'fixed', maxChunkSize: 10, overlap: 0 },
      embeddingBatchSize: 1,
      embedConcurrency: 4,
    });
    await expect(
      prePipeline.ingest({
        documentId: 'doc-pre-abort',
        content: 'x'.repeat(50),
        source: 's.txt',
        signal: preAborted.signal,
      }),
    ).rejects.toThrow('already cancelled');
    expect(embedSpy).not.toHaveBeenCalled();
    expect(insertSpy).not.toHaveBeenCalled();

    // 2. Sibling embed requests receive an aborted signal promptly when batch 0 fails
    let siblingAbortedCount = 0;
    let started = 0;
    const abortStart = performance.now();
    const abortPipeline = createRAGPipeline({
      provider: {
        name: 'mock',
        complete: async () => {
          throw new Error('unused');
        },
        async *stream() {
          yield { type: 'done' as const };
        },
        embed(req: { texts: string[]; signal?: AbortSignal }) {
          const idx = started++;
          if (idx === 0) {
            return Promise.reject(new Error('401 Unauthorized'));
          }
          return new Promise((resolve, reject) => {
            const onAbort = () => {
              siblingAbortedCount++;
              reject(new Error('sibling aborted'));
            };
            if (req.signal?.aborted) {
              onAbort();
              return;
            }
            req.signal?.addEventListener('abort', onAbort, { once: true });
            setTimeout(() => {
              req.signal?.removeEventListener('abort', onAbort);
              resolve({
                embeddings: req.texts.map(() => [1]),
                model: 'mock-embed',
                usage: { totalTokens: 1 },
              });
            }, 500);
          });
        },
      },
      vectorStore: createInMemoryVectorStore(),
      chunkConfig: { strategy: 'fixed', maxChunkSize: 10, overlap: 0 },
      embeddingBatchSize: 1,
      embedConcurrency: 4,
    });
    await expect(
      abortPipeline.ingest({
        documentId: 'doc-abort-siblings',
        content: 'x'.repeat(80),
        source: 's.txt',
      }),
    ).rejects.toThrow('401 Unauthorized');
    expect(performance.now() - abortStart).toBeLessThan(250);
    expect(siblingAbortedCount).toBeGreaterThanOrEqual(1);

    // 3. onEmbeddingCost callbacks never overlap even under embedConcurrency > 1
    let activeCostCallbacks = 0;
    let maxActiveCostCallbacks = 0;
    let costCalls = 0;
    const serialPipeline = createRAGPipeline({
      provider: {
        name: 'mock',
        complete: async () => {
          throw new Error('unused');
        },
        async *stream() {
          yield { type: 'done' as const };
        },
        async embed(req: { texts: string[] }) {
          await sleep(1);
          return {
            embeddings: req.texts.map(() => [1]),
            model: 'mock-embed',
            usage: { totalTokens: req.texts.length },
            cost: 0.01,
          };
        },
      },
      vectorStore: createInMemoryVectorStore(),
      chunkConfig: { strategy: 'fixed', maxChunkSize: 10, overlap: 0 },
      embeddingBatchSize: 1,
      embedConcurrency: 4,
      async onEmbeddingCost() {
        activeCostCallbacks++;
        maxActiveCostCallbacks = Math.max(maxActiveCostCallbacks, activeCostCallbacks);
        await sleep(5);
        costCalls++;
        activeCostCallbacks--;
      },
    });
    await serialPipeline.ingest({
      documentId: 'doc-serial-cost',
      content: 'x'.repeat(60),
      source: 's.txt',
    });
    expect(costCalls).toBe(6);
    expect(maxActiveCostCallbacks).toBe(1);

    // 4. Mid-ingest external abort prevents vectorStore.insert even if provider ignores signal
    const midAbort = new AbortController();
    const midInsertSpy = vi.fn();
    let midCostCalls = 0;
    const midAbortPipeline = createRAGPipeline({
      provider: {
        name: 'mock',
        complete: async () => {
          throw new Error('unused');
        },
        async *stream() {
          yield { type: 'done' as const };
        },
        async embed(req: { texts: string[] }) {
          // Ignores req.signal intentionally, triggers abort before resolving
          await sleep(5);
          midAbort.abort(new Error('mid-flight cancel'));
          return {
            embeddings: req.texts.map(() => [1]),
            model: 'mock-embed',
            usage: { totalTokens: req.texts.length },
            cost: 0.02,
          };
        },
      },
      vectorStore: {
        insert: midInsertSpy,
        search: async () => [],
        deleteByDocumentId: async () => {},
      },
      chunkConfig: { strategy: 'fixed', maxChunkSize: 10, overlap: 0 },
      embeddingBatchSize: 1,
      embedConcurrency: 2,
      onEmbeddingCost() {
        midCostCalls++;
      },
    });
    await expect(
      midAbortPipeline.ingest({
        documentId: 'doc-mid-abort',
        content: 'x'.repeat(40),
        source: 's.txt',
        signal: midAbort.signal,
      }),
    ).rejects.toThrow('mid-flight cancel');
    expect(midInsertSpy).not.toHaveBeenCalled();
    expect(midCostCalls).toBeGreaterThanOrEqual(1);

    // 5. Throwing onEmbeddingCost immediately aborts sibling in-flight embed requests
    let costAbortSiblings = 0;
    let costStarted = 0;
    const costThrowStart = performance.now();
    const costThrowPipeline = createRAGPipeline({
      provider: {
        name: 'mock',
        complete: async () => {
          throw new Error('unused');
        },
        async *stream() {
          yield { type: 'done' as const };
        },
        embed(req: { texts: string[]; signal?: AbortSignal }) {
          const idx = costStarted++;
          if (idx === 0) {
            return Promise.resolve({
              embeddings: req.texts.map(() => [1]),
              model: 'mock-embed',
              usage: { totalTokens: 1 },
              cost: 5,
            });
          }
          return new Promise((resolve, reject) => {
            const onAbort = () => {
              costAbortSiblings++;
              reject(new Error('aborted by cost throw'));
            };
            if (req.signal?.aborted) {
              onAbort();
              return;
            }
            req.signal?.addEventListener('abort', onAbort, { once: true });
            setTimeout(() => {
              req.signal?.removeEventListener('abort', onAbort);
              resolve({
                embeddings: req.texts.map(() => [1]),
                model: 'mock-embed',
                usage: { totalTokens: 1 },
              });
            }, 500);
          });
        },
      },
      vectorStore: createInMemoryVectorStore(),
      chunkConfig: { strategy: 'fixed', maxChunkSize: 10, overlap: 0 },
      embeddingBatchSize: 1,
      embedConcurrency: 4,
      onEmbeddingCost() {
        throw new Error('budget exceeded');
      },
    });
    await expect(
      costThrowPipeline.ingest({
        documentId: 'doc-cost-throw',
        content: 'x'.repeat(80),
        source: 's.txt',
      }),
    ).rejects.toThrow('budget exceeded');
    expect(performance.now() - costThrowStart).toBeLessThan(250);
    expect(costAbortSiblings).toBeGreaterThanOrEqual(1);

    // 6. Preserves `this` receiver when onEmbeddingCost is a method on a config class/object
    class TrackingConfig {
      spend = 0;
      readonly provider = {
        name: 'mock',
        complete: async () => {
          throw new Error('unused');
        },
        async *stream() {
          yield { type: 'done' as const };
        },
        async embed(req: { texts: string[] }) {
          return {
            embeddings: req.texts.map(() => [1, 0]),
            model: 'mock-embed',
            usage: { totalTokens: req.texts.length * 5 },
            cost: 5,
          };
        },
      };
      readonly vectorStore = createInMemoryVectorStore();
      onEmbeddingCost(info: { cost: number }) {
        this.spend += info.cost;
      }
    }
    const trackingConfig = new TrackingConfig();
    const trackingPipeline = createRAGPipeline(trackingConfig);
    const trackingRes = await trackingPipeline.ingest({
      documentId: 'doc-this-binding',
      content: 'hello world',
      source: 's.txt',
    });
    expect(trackingRes.chunkCount).toBe(1);
    expect(trackingConfig.spend).toBe(5);
  });
});
