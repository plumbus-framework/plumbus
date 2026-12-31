// ── RAG Pipeline ──
// Ingestion, embedding, storage, and retrieval

import type { AIDocument } from '../../types/context.js';
import { type AIProviderAdapter, assertRequestTimeout } from '../provider.js';
import { type ChunkConfig, chunkDocument, type DocumentChunk } from './chunking.js';

// ── Ingestion Input ──
export interface IngestDocumentInput {
  /** Unique document identifier */
  documentId: string;
  /** Raw text content */
  content: string;
  /** Source reference (URL, file path, etc.) */
  source: string;
  /** Tenant isolation */
  tenantId?: string;
  /** Data classification level */
  classification?: string;
  /** Additional metadata */
  metadata?: Record<string, unknown>;
  /**
   * Provider request timeout in ms for each embedding batch; unset keeps the adapter's
   * `requestTimeout` (`EmbeddingRequest.timeout`).
   */
  timeoutMs?: number;
  /**
   * Cancels the ingest: passed to each embedding request (`EmbeddingRequest.signal`), and once
   * it fires no further batch is embedded and nothing is stored. Its abort is rethrown as raised.
   */
  signal?: AbortSignal;
}

// ── Stored Chunk ──
export interface StoredChunk {
  id: string;
  documentId: string;
  content: string;
  chunkIndex: number;
  embedding: number[];
  source?: string;
  tenantId?: string;
  classification?: string;
  metadata?: Record<string, unknown>;
}

// ── Retrieval Query ──
export interface RetrievalQuery {
  query: string;
  tenantId?: string;
  /** Named RAG corpus / collection (matched against chunk metadata.corpus) */
  corpus?: string;
  /** Metadata key-value filters (all keys must match) */
  filter?: Record<string, unknown>;
  /** Max classification level allowed (default: no filter) */
  maxClassification?: string;
  /** Max results (default: 5) */
  limit?: number;
  /** Minimum similarity score (default: 0.0) */
  minScore?: number;
  /**
   * Provider request timeout in ms for embedding the query; unset keeps the adapter's
   * `requestTimeout` (`EmbeddingRequest.timeout`).
   */
  timeoutMs?: number;
  /**
   * Cancels the retrieval: passed to the query's embedding request (`EmbeddingRequest.signal`),
   * and once it fires the vector store is not searched. Its abort is rethrown as raised.
   */
  signal?: AbortSignal;
  /** @internal Wraps the embedding provider for this query (hard AI spending limits). */
  guardProvider?: (provider: AIProviderAdapter) => AIProviderAdapter;
}

// ── Vector Store Interface ──
export interface VectorStore {
  insert(chunks: StoredChunk[]): Promise<void>;
  search(
    embedding: number[],
    options: {
      tenantId?: string;
      maxClassification?: string;
      limit: number;
      minScore: number;
    },
  ): Promise<Array<StoredChunk & { score: number }>>;
  deleteByDocumentId(documentId: string): Promise<void>;
}

// ── RAG Pipeline ──
export interface RAGPipeline {
  /** `retrieve` embeds through `query.guardProvider`, so spending limits cover it. */
  readonly supportsProviderGuard?: true;
  ingest(input: IngestDocumentInput): Promise<{ documentId: string; chunkCount: number }>;
  retrieve(query: RetrievalQuery): Promise<AIDocument[]>;
  deleteDocument(documentId: string): Promise<void>;
}

export interface RAGPipelineConfig {
  provider: AIProviderAdapter;
  vectorStore: VectorStore;
  chunkConfig?: ChunkConfig;
  embeddingModel?: string;
  /** Max chunks to embed in a single batch (default: 100) */
  embeddingBatchSize?: number;
  /**
   * Max concurrent `provider.embed()` batch requests during `ingest()` (default: 1, clamped >= 1).
   * Opt in to values > 1 to hide embedding API round-trip latency while preserving deterministic
   * chunk ordering and serialized `onEmbeddingCost` callbacks. Note that higher concurrency
   * increases peak provider rate-limit usage and in-flight spend before a failure aborts siblings.
   */
  embedConcurrency?: number;
  /**
   * When true, insert each embedding batch into the vector store immediately in order
   * using a bounded sliding window (at most `embedConcurrency` batches ahead of the next
   * uninserted batch) to reduce peak memory on huge documents. Defaults to false so all chunks
   * are written only after all embedding calls succeed (preserving atomic ingest).
   */
  insertPerBatch?: boolean;
  /**
   * Invoked after each `provider.embed(...)` call inside the pipeline. Lets
   * consumers record embedding-API spend (e.g. into a per-tenant cost ledger).
   * `operation` distinguishes ingest-batch embeds from retrieval-query embeds.
   * Awaited in serialized order even when `embedConcurrency > 1`.
   */
  onEmbeddingCost?: (info: {
    operation: 'ingest' | 'retrieve';
    model: string;
    totalTokens: number;
    cost: number;
    /** False means this legacy numeric zero represents unknown pricing. */
    costAvailable?: boolean;
  }) => void | Promise<void>;
}

export function createRAGPipeline(config: RAGPipelineConfig): RAGPipeline {
  const { provider, vectorStore } = config;
  const rawBatchSize = config.embeddingBatchSize ?? 100;
  const batchSize = Number.isFinite(rawBatchSize) ? Math.max(1, Math.floor(rawBatchSize)) : 100;
  const rawConcurrency = config.embedConcurrency ?? 1;
  const embedConcurrency = Number.isFinite(rawConcurrency)
    ? Math.max(1, Math.floor(rawConcurrency))
    : 1;

  return {
    supportsProviderGuard: true,
    async ingest(input: IngestDocumentInput) {
      // Refused before any embedding request, whichever adapter (some never check it).
      if (input.timeoutMs !== undefined) assertRequestTimeout(input.timeoutMs);
      input.signal?.throwIfAborted();

      // 1. Chunk the document
      const chunks: DocumentChunk[] = chunkDocument(input.content, config.chunkConfig);
      if (chunks.length === 0) {
        return { documentId: input.documentId, chunkCount: 0 };
      }

      // 2. Generate embeddings in bounded concurrent batches. By default, accumulate
      // in deterministic batch order and insert once after all embedding batches succeed
      // so a mid-document failure leaves no partial chunks; opt into `insertPerBatch: true`
      // for bounded-window ordered streaming inserts.
      const insertPerBatch = config.insertPerBatch === true;
      const batches: DocumentChunk[][] = [];
      for (let i = 0; i < chunks.length; i += batchSize) {
        batches.push(chunks.slice(i, i + batchSize));
      }

      const ingestAbort = new AbortController();
      // Only parallel requests have siblings to stop when one of them fails.
      const embedSignal = embedConcurrency > 1 ? ingestAbort.signal : input.signal;
      const batchResults: Array<StoredChunk[] | undefined> = insertPerBatch
        ? []
        : new Array(batches.length);
      const readyForStreamInsert = new Map<number, StoredChunk[]>();
      let nextStreamInsertIdx = 0;
      let streamInsertChain: Promise<void> = Promise.resolve();
      let costChain: Promise<void> = Promise.resolve();
      let totalChunks = 0;

      let nextBatchIdx = 0;
      let hasError = false;
      let firstError: unknown;
      const streamWindowWaiters: Array<() => void> = [];

      const wakeStreamWindow = (): void => {
        while (streamWindowWaiters.length > 0) {
          streamWindowWaiters.shift()?.();
        }
      };

      const waitForStreamWindow = (): Promise<void> =>
        new Promise((resolve) => {
          streamWindowWaiters.push(resolve);
        });

      const recordError = (err: unknown): void => {
        if (!hasError) {
          hasError = true;
          firstError = err;
          if (!ingestAbort.signal.aborted) {
            ingestAbort.abort(err);
          }
          wakeStreamWindow();
        }
      };

      const onExternalAbort = (): void => {
        recordError(input.signal?.reason);
      };
      input.signal?.addEventListener('abort', onExternalAbort, { once: true });

      const recordEmbeddingCostSerialized = (info: {
        operation: 'ingest';
        model: string;
        totalTokens: number;
        cost: number;
        costAvailable: boolean;
      }): Promise<void> => {
        const callback = config.onEmbeddingCost;
        if (!callback) return Promise.resolve();
        const next = costChain.then(async () => {
          await callback.call(config, info);
        });
        costChain = next.catch((err) => {
          recordError(err);
        });
        return next;
      };

      const flushStreamInserts = (): Promise<void> => {
        const next = streamInsertChain.then(async () => {
          while (
            !hasError &&
            !ingestAbort.signal.aborted &&
            readyForStreamInsert.has(nextStreamInsertIdx)
          ) {
            const batchChunks = readyForStreamInsert.get(nextStreamInsertIdx);
            if (batchChunks && batchChunks.length > 0) {
              await vectorStore.insert(batchChunks);
              totalChunks += batchChunks.length;
            }
            readyForStreamInsert.delete(nextStreamInsertIdx);
            nextStreamInsertIdx += 1;
            wakeStreamWindow();
          }
        });
        // Keep the chain settled so subsequent callers don't observe unhandled rejections
        streamInsertChain = next.catch((err) => {
          recordError(err);
        });
        return next;
      };

      const runWorker = async (): Promise<void> => {
        while (!hasError && !ingestAbort.signal.aborted) {
          if (insertPerBatch) {
            while (
              !hasError &&
              !ingestAbort.signal.aborted &&
              nextBatchIdx < batches.length &&
              nextBatchIdx >= nextStreamInsertIdx + embedConcurrency
            ) {
              await waitForStreamWindow();
            }
            if (hasError || ingestAbort.signal.aborted) break;
          }
          const batchIdx = nextBatchIdx;
          if (batchIdx >= batches.length) break;
          nextBatchIdx += 1;
          const batch = batches[batchIdx];
          if (!batch) break;

          try {
            const embeddingResponse = await provider.embed({
              texts: batch.map((c) => c.content),
              model: config.embeddingModel,
              ...(input.timeoutMs !== undefined ? { timeout: input.timeoutMs } : {}),
              ...(embedSignal !== undefined ? { signal: embedSignal } : {}),
            });

            if (config.onEmbeddingCost) {
              await recordEmbeddingCostSerialized({
                operation: 'ingest',
                model: embeddingResponse.model,
                totalTokens: embeddingResponse.usage.totalTokens,
                cost: embeddingResponse.cost ?? 0,
                costAvailable: embeddingResponse.cost != null,
              });
            }

            if (hasError || ingestAbort.signal.aborted) break;

            const batchChunks: StoredChunk[] = [];
            for (let j = 0; j < batch.length; j++) {
              const chunk = batch[j];
              const emb = embeddingResponse.embeddings[j];
              if (!chunk || !emb) continue;
              batchChunks.push({
                id: crypto.randomUUID(),
                documentId: input.documentId,
                content: chunk.content,
                chunkIndex: chunk.index,
                embedding: emb,
                source: input.source,
                tenantId: input.tenantId,
                classification: input.classification,
                metadata: input.metadata,
              });
            }

            if (insertPerBatch) {
              readyForStreamInsert.set(batchIdx, batchChunks);
              await flushStreamInserts();
            } else {
              batchResults[batchIdx] = batchChunks;
            }
          } catch (err) {
            recordError(err);
            break;
          }
        }
      };

      try {
        const workerCount = Math.min(embedConcurrency, batches.length);
        const workers: Promise<void>[] = [];
        for (let w = 0; w < workerCount; w++) {
          workers.push(runWorker());
        }
        // Wait for all in-flight workers, serialized cost callbacks, and any stream inserts
        // to settle cleanly so there are zero unhandled rejections or dangling background work.
        await Promise.all(workers);
        await costChain;
        if (insertPerBatch) {
          await streamInsertChain;
        }
      } finally {
        input.signal?.removeEventListener('abort', onExternalAbort);
        wakeStreamWindow();
      }

      if (hasError) {
        throw firstError;
      }
      if (ingestAbort.signal.aborted) {
        throw ingestAbort.signal.reason;
      }

      if (!insertPerBatch) {
        const bufferedChunks: StoredChunk[] = [];
        for (const batchChunks of batchResults) {
          if (batchChunks && batchChunks.length > 0) {
            bufferedChunks.push(...batchChunks);
          }
        }
        if (bufferedChunks.length > 0) {
          await vectorStore.insert(bufferedChunks);
          totalChunks = bufferedChunks.length;
        }
      }

      return { documentId: input.documentId, chunkCount: totalChunks };
    },

    async retrieve(query: RetrievalQuery): Promise<AIDocument[]> {
      const limit = query.limit ?? 5;
      const minScore = query.minScore ?? 0.0;
      if (query.timeoutMs !== undefined) assertRequestTimeout(query.timeoutMs);
      // An already-cancelled retrieval costs nothing, whichever adapter.
      query.signal?.throwIfAborted();

      // 1. Embed the query
      const embedder = query.guardProvider?.(provider) ?? provider;
      const embeddingResponse = await embedder.embed({
        texts: [query.query],
        model: config.embeddingModel,
        ...(query.timeoutMs !== undefined ? { timeout: query.timeoutMs } : {}),
        ...(query.signal !== undefined ? { signal: query.signal } : {}),
      });

      if (config.onEmbeddingCost) {
        await config.onEmbeddingCost({
          operation: 'retrieve',
          model: embeddingResponse.model,
          totalTokens: embeddingResponse.usage.totalTokens,
          cost: embeddingResponse.cost ?? 0,
          costAvailable: embeddingResponse.cost != null,
        });
      }

      const queryEmbedding = embeddingResponse.embeddings[0];
      if (!queryEmbedding) return [];

      // 2. Search vector store (its embedding spend is reported above, cancelled or not)
      query.signal?.throwIfAborted();
      const results = await vectorStore.search(queryEmbedding, {
        tenantId: query.tenantId,
        maxClassification: query.maxClassification,
        limit,
        minScore,
      });

      // 3. Corpus + metadata filter
      const filtered = results.filter((r) => {
        // Defense in depth for custom stores that omit the search predicate.
        if ((r.tenantId ?? undefined) !== (query.tenantId ?? undefined)) return false;
        if (query.corpus) {
          const c = r.metadata?.corpus ?? r.metadata?.collection;
          if (c !== query.corpus) return false;
        }
        if (query.filter) {
          for (const [k, v] of Object.entries(query.filter)) {
            if (r.metadata?.[k] !== v) return false;
          }
        }
        return true;
      });

      // 4. Deduplicate by documentId+chunkIndex
      const seen = new Set<string>();
      const deduplicated = filtered.filter((r) => {
        const key = `${r.documentId}:${r.chunkIndex}`;
        if (seen.has(key)) return false;
        seen.add(key);
        return true;
      });

      // 4. Map to AIDocument
      return deduplicated.map((r) => ({
        content: r.content,
        source: r.source ?? r.documentId,
        score: r.score,
        metadata: {
          ...r.metadata,
          documentId: r.documentId,
          chunkIndex: r.chunkIndex,
          classification: r.classification,
        },
      }));
    },

    async deleteDocument(documentId: string) {
      await vectorStore.deleteByDocumentId(documentId);
    },
  };
}

// ── In-Memory Vector Store (for testing) ──
function toFloat64Vector(vec: number[]): { data: Float64Array; norm: number } {
  const len = vec.length;
  const data = new Float64Array(len);
  let magSq = 0;
  for (let i = 0; i < len; i++) {
    const v = vec[i] ?? 0;
    data[i] = v;
    magSq += v * v;
  }
  return { data, norm: Math.sqrt(magSq) };
}

interface ScoredCandidate {
  chunk: StoredChunk;
  score: number;
  order: number;
}

function isWorseCandidate(a: ScoredCandidate, b: ScoredCandidate): boolean {
  return a.score !== b.score ? a.score < b.score : a.order > b.order;
}

function heapSiftUp(heap: ScoredCandidate[], idx: number): void {
  let i = idx;
  while (i > 0) {
    const parent = (i - 1) >> 1;
    const childItem = heap[i];
    const parentItem = heap[parent];
    if (!childItem || !parentItem || !isWorseCandidate(childItem, parentItem)) break;
    heap[i] = parentItem;
    heap[parent] = childItem;
    i = parent;
  }
}

function heapSiftDown(heap: ScoredCandidate[], idx: number): void {
  const len = heap.length;
  let i = idx;
  while (true) {
    const left = (i << 1) + 1;
    const right = left + 1;
    let worst = i;
    const worstItem = heap[worst];
    if (!worstItem) break;
    const leftItem = left < len ? heap[left] : undefined;
    if (leftItem && isWorseCandidate(leftItem, worstItem)) {
      worst = left;
    }
    const currWorst = heap[worst];
    const rightItem = right < len ? heap[right] : undefined;
    if (rightItem && currWorst && isWorseCandidate(rightItem, currWorst)) {
      worst = right;
    }
    if (worst === i) break;
    const tmp = heap[i];
    const swapItem = heap[worst];
    if (tmp && swapItem) {
      heap[i] = swapItem;
      heap[worst] = tmp;
    }
    i = worst;
  }
}

export function createInMemoryVectorStore(): VectorStore {
  const chunks: StoredChunk[] = [];
  const vectors: Float64Array[] = [];
  const norms: number[] = [];

  return {
    async insert(newChunks: StoredChunk[]) {
      for (let i = 0; i < newChunks.length; i++) {
        const chunk = newChunks[i];
        if (!chunk) continue;
        const embeddingSnapshot = chunk.embedding.slice();
        const { data, norm } = toFloat64Vector(embeddingSnapshot);
        chunks.push({ ...chunk, embedding: embeddingSnapshot });
        vectors.push(data);
        norms.push(norm);
      }
    },

    async search(embedding, options) {
      const { limit, minScore } = options;
      const effectiveLimit = Number.isNaN(limit) ? 0 : Math.floor(limit);
      if (effectiveLimit <= 0) return [];

      const tenantId = options.tenantId ?? undefined;
      const { data: qVec, norm: qNorm } = toFloat64Vector(embedding);
      const qLen = qVec.length;

      const useSmallTopK = effectiveLimit <= 64;
      const topChunks: StoredChunk[] = [];
      const topScores: number[] = [];
      const heap: ScoredCandidate[] = [];

      for (let i = 0; i < chunks.length; i++) {
        const c = chunks[i];
        if (!c || (c.tenantId ?? undefined) !== tenantId) continue;

        const cVec = vectors[i] as Float64Array;
        let score: number;
        if (cVec.length === qLen) {
          const cNorm = norms[i] as number;
          const denom = qNorm * cNorm;
          if (denom === 0) {
            score = 0;
          } else if (Number.isNaN(denom)) {
            score = Number.NaN;
          } else {
            let dot = 0;
            for (let d = 0; d < qLen; d++) {
              dot += (qVec[d] as number) * (cVec[d] as number);
            }
            score = dot / denom;
          }
        } else {
          let dot = 0;
          let magB = 0;
          const overlap = Math.min(qLen, cVec.length);
          for (let d = 0; d < overlap; d++) {
            const bi = cVec[d] as number;
            dot += (qVec[d] as number) * bi;
            magB += bi * bi;
          }
          if (qLen > overlap) {
            for (let d = overlap; d < qLen; d++) {
              dot += (qVec[d] as number) * 0;
            }
          }
          if (Number.isNaN(dot)) {
            score = Number.NaN;
          } else {
            const denom = qNorm * Math.sqrt(magB);
            score = denom === 0 ? 0 : dot / denom;
          }
        }

        if (!(score >= minScore)) continue;

        if (useSmallTopK) {
          const count = topScores.length;
          if (count < effectiveLimit) {
            let pos = count;
            while (pos > 0 && (topScores[pos - 1] as number) < score) {
              topScores[pos] = topScores[pos - 1] as number;
              topChunks[pos] = topChunks[pos - 1] as StoredChunk;
              pos--;
            }
            topScores[pos] = score;
            topChunks[pos] = c;
          } else if (score > (topScores[effectiveLimit - 1] as number)) {
            let pos = effectiveLimit - 1;
            while (pos > 0 && (topScores[pos - 1] as number) < score) {
              topScores[pos] = topScores[pos - 1] as number;
              topChunks[pos] = topChunks[pos - 1] as StoredChunk;
              pos--;
            }
            topScores[pos] = score;
            topChunks[pos] = c;
          }
        } else if (heap.length < effectiveLimit) {
          heap.push({ chunk: c, score, order: i });
          heapSiftUp(heap, heap.length - 1);
        } else {
          const worst = heap[0];
          if (worst && score > worst.score) {
            heap[0] = { chunk: c, score, order: i };
            heapSiftDown(heap, 0);
          }
        }
      }

      if (useSmallTopK) {
        const results: Array<StoredChunk & { score: number }> = new Array(topChunks.length);
        for (let i = 0; i < topChunks.length; i++) {
          const chunk = topChunks[i] as StoredChunk;
          results[i] = {
            ...chunk,
            embedding: chunk.embedding.slice(),
            score: topScores[i] as number,
          };
        }
        return results;
      }

      heap.sort((a, b) => (b.score !== a.score ? b.score - a.score : a.order - b.order));
      return heap.map((item) => ({
        ...item.chunk,
        embedding: item.chunk.embedding.slice(),
        score: item.score,
      }));
    },

    async deleteByDocumentId(documentId: string) {
      let write = 0;
      for (let read = 0; read < chunks.length; read++) {
        const chunk = chunks[read];
        if (chunk && chunk.documentId !== documentId) {
          if (write !== read) {
            chunks[write] = chunk;
            vectors[write] = vectors[read] as Float64Array;
            norms[write] = norms[read] as number;
          }
          write++;
        }
      }
      chunks.length = write;
      vectors.length = write;
      norms.length = write;
    },
  };
}
