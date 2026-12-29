// ── RAG Pipeline ──
// Ingestion, embedding, storage, and retrieval

import type { AIDocument } from '../../types/context.js';
import type { AIProviderAdapter } from '../provider.js';
import { chunkDocument, type ChunkConfig, type DocumentChunk } from './chunking.js';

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
  /** Optional abort signal forwarded to embedding calls */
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
  /** Optional abort signal forwarded to embedding calls */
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
   * Max concurrent `provider.embed()` batch requests during `ingest()` (default: 8, clamped >= 1).
   * Preserves deterministic chunk ordering while hiding embedding API round-trip latency.
   */
  embedConcurrency?: number;
  /**
   * When true, insert each embedding batch into the vector store immediately to
   * reduce peak memory on huge documents. Defaults to false so all chunks are
   * written only after all embedding calls succeed (preserving atomic ingest).
   */
  insertPerBatch?: boolean;
  /**
   * Invoked after each `provider.embed(...)` call inside the pipeline. Lets
   * consumers record embedding-API spend (e.g. into a per-tenant cost ledger).
   * `operation` distinguishes ingest-batch embeds from retrieval-query embeds.
   * Awaited if the callback returns a promise.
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
  const rawConcurrency = config.embedConcurrency ?? 8;
  const embedConcurrency = Number.isFinite(rawConcurrency)
    ? Math.max(1, Math.floor(rawConcurrency))
    : 8;

  return {
    supportsProviderGuard: true,
    async ingest(input: IngestDocumentInput) {
      // 1. Chunk the document
      const chunks: DocumentChunk[] = chunkDocument(input.content, config.chunkConfig);
      if (chunks.length === 0) {
        return { documentId: input.documentId, chunkCount: 0 };
      }

      // 2. Generate embeddings in bounded concurrent batches. By default, accumulate
      // in deterministic batch order and insert once after all embedding batches succeed
      // so a mid-document failure leaves no partial chunks; opt into `insertPerBatch: true`
      // for ordered streaming inserts.
      const insertPerBatch = config.insertPerBatch === true;
      const batches: DocumentChunk[][] = [];
      for (let i = 0; i < chunks.length; i += batchSize) {
        batches.push(chunks.slice(i, i + batchSize));
      }

      const batchResults: Array<StoredChunk[] | undefined> = insertPerBatch
        ? []
        : new Array(batches.length);
      const readyForStreamInsert = new Map<number, StoredChunk[]>();
      let nextStreamInsertIdx = 0;
      let streamInsertChain: Promise<void> = Promise.resolve();
      let totalChunks = 0;

      let nextBatchIdx = 0;
      let hasError = false;
      let firstError: unknown;

      const recordError = (err: unknown): void => {
        if (!hasError) {
          hasError = true;
          firstError = err;
        }
      };

      const flushStreamInserts = (): Promise<void> => {
        const next = streamInsertChain.then(async () => {
          while (!hasError && readyForStreamInsert.has(nextStreamInsertIdx)) {
            const batchChunks = readyForStreamInsert.get(nextStreamInsertIdx);
            readyForStreamInsert.delete(nextStreamInsertIdx);
            nextStreamInsertIdx += 1;
            if (batchChunks && batchChunks.length > 0) {
              await vectorStore.insert(batchChunks);
              totalChunks += batchChunks.length;
            }
          }
        });
        // Keep the chain settled so subsequent callers don't observe unhandled rejections
        streamInsertChain = next.catch((err) => {
          recordError(err);
        });
        return next;
      };

      const runWorker = async (): Promise<void> => {
        while (!hasError) {
          const batchIdx = nextBatchIdx;
          if (batchIdx >= batches.length) break;
          nextBatchIdx += 1;
          const batch = batches[batchIdx];
          if (!batch) break;

          try {
            const embeddingResponse = await provider.embed({
              texts: batch.map((c) => c.content),
              model: config.embeddingModel,
              signal: input.signal,
            });

            if (config.onEmbeddingCost) {
              await config.onEmbeddingCost({
                operation: 'ingest',
                model: embeddingResponse.model,
                totalTokens: embeddingResponse.usage.totalTokens,
                cost: embeddingResponse.cost ?? 0,
                costAvailable: embeddingResponse.cost != null,
              });
            }

            if (hasError) break;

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

      const workerCount = Math.min(embedConcurrency, batches.length);
      const workers: Promise<void>[] = [];
      for (let w = 0; w < workerCount; w++) {
        workers.push(runWorker());
      }
      // Wait for all in-flight workers and any serialized stream inserts to settle
      // cleanly so there are zero unhandled rejections or dangling background work.
      await Promise.all(workers);
      if (insertPerBatch) {
        await streamInsertChain;
      }

      if (hasError) {
        throw firstError;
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

      // 1. Embed the query
      const embedder = query.guardProvider?.(provider) ?? provider;
      const embeddingResponse = await embedder.embed({
        texts: [query.query],
        model: config.embeddingModel,
        signal: query.signal,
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

      // 2. Search vector store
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
export function createInMemoryVectorStore(): VectorStore {
  const chunks: StoredChunk[] = [];

  function cosineSimilarity(a: number[], b: number[]): number {
    let dot = 0;
    let magA = 0;
    let magB = 0;
    for (let i = 0; i < a.length; i++) {
      const ai = a[i] ?? 0;
      const bi = b[i] ?? 0;
      dot += ai * bi;
      magA += ai * ai;
      magB += bi * bi;
    }
    const denom = Math.sqrt(magA) * Math.sqrt(magB);
    return denom === 0 ? 0 : dot / denom;
  }

  return {
    async insert(newChunks: StoredChunk[]) {
      chunks.push(...newChunks);
    },

    async search(embedding, options) {
      const filtered = chunks.filter((c) => {
        if ((c.tenantId ?? undefined) !== (options.tenantId ?? undefined)) return false;
        return true;
      });

      const scored = filtered
        .map((c) => ({
          ...c,
          score: cosineSimilarity(embedding, c.embedding),
        }))
        .filter((c) => c.score >= options.minScore)
        .sort((a, b) => b.score - a.score)
        .slice(0, options.limit);

      return scored;
    },

    async deleteByDocumentId(documentId: string) {
      const idxs: number[] = [];
      for (let i = chunks.length - 1; i >= 0; i--) {
        if (chunks[i]?.documentId === documentId) idxs.push(i);
      }
      for (const idx of idxs) {
        chunks.splice(idx, 1);
      }
    },
  };
}
