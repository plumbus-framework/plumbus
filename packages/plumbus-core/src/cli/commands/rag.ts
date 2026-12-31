// ── plumbus rag ingest ──
// Invoke RAG ingestion pipeline from CLI

import type { Command } from 'commander';
import * as fs from 'node:fs';
import { pathToFileURL } from 'node:url';
import { z } from 'zod';
import {
  createProviderAdapter,
  createRAGPipeline,
  type AIProviderAdapter,
  type VectorStore,
} from '../../ai/index.js';
import { loadAppConfig } from '../../config/index.js';
import { DataValidationError } from '../../errors/index.js';
import { info, error as logError, resolvePath, success } from '../utils.js';

export interface RagIngestOptions {
  source?: string;
  tenantId?: string;
  classification?: string;
  corpus?: string;
  json?: boolean;
}

/** Read file content for ingestion */
export function readDocumentContent(filePath: string): string {
  return fs.readFileSync(filePath, 'utf-8');
}

/** Validate that a path exists and is a file */
export function validateFilePath(filePath: string): boolean {
  return fs.existsSync(filePath) && fs.statSync(filePath).isFile();
}

async function loadIngestProvider(): Promise<AIProviderAdapter> {
  const { ai } = await loadAppConfig();
  if (!ai?.apiKey?.trim()) {
    throw new DataValidationError('RAG ingestion requires ai.provider and ai.apiKey.');
  }
  if (
    ai.provider !== 'openai' ||
    (process.env.AI_PROVIDER && process.env.AI_PROVIDER !== ai.provider)
  ) {
    throw new DataValidationError(
      'RAG CLI ingestion requires ai.provider "openai". For other providers use createRAGPipeline().ingest().',
    );
  }
  const baseUrl = ai.baseUrl;
  if (process.env.AI_BASE_URL !== undefined && process.env.AI_BASE_URL !== baseUrl) {
    throw new DataValidationError(
      'Set AI_PROVIDER and AI_API_KEY alongside AI_BASE_URL, or configure ai.baseUrl in the app.',
    );
  }
  if (
    baseUrl !== undefined &&
    !z
      .string()
      .url()
      .regex(/^https?:\/\//i)
      .safeParse(baseUrl).success
  ) {
    throw new DataValidationError('Invalid ai.baseUrl for RAG ingestion');
  }
  const provider = createProviderAdapter(ai.provider, {
    ...ai,
    baseUrl: baseUrl?.replace(/\/+$/, ''),
  });

  // The pipeline can otherwise skip individual chunks with missing embeddings.
  return {
    ...provider,
    async embed(request) {
      const response = await provider.embed(request);
      if (
        response.embeddings.length !== request.texts.length ||
        response.embeddings.some((embedding) => !embedding?.length)
      ) {
        throw new DataValidationError('Incomplete embeddings received. No chunks were stored.');
      }
      return response;
    },
  };
}

const storeSchema = z.object({
  durable: z.literal(true),
  insert: z.function(),
  search: z.function(),
  deleteByDocumentId: z.function(),
  close: z.function().optional(),
});

async function loadIngestStore(): Promise<VectorStore & { close?(): void | Promise<void> }> {
  const entry = ['app/rag/index.ts', 'app/rag/index.js']
    .map((file) => resolvePath(file))
    .find(validateFilePath);
  const module = entry
    ? await (await import('tsx/esm/api')).tsImport(pathToFileURL(entry).href, import.meta.url)
    : undefined;
  const store = module?.vectorStore;
  if (!storeSchema.safeParse(store).success) {
    throw new DataValidationError(
      'Export a persistent vectorStore with durable: true from app/rag/index.ts before ingesting documents.',
    );
  }
  // Preserve the original store instance, including private fields and method receivers.
  return store;
}

export function registerRagCommand(program: Command): void {
  const cmd = program.command('rag').description('RAG pipeline management');

  cmd
    .command('ingest <path>')
    .description('Ingest a document into the app’s durable RAG vector store')
    .option('--source <source>', 'Source label for the document')
    .option('--tenant-id <tenantId>', 'Tenant ID for isolation')
    .option('--classification <level>', 'Data classification level')
    .option('--corpus <name>', 'Corpus name for retrieval')
    .option('--json', 'Output as JSON')
    .action(async (docPath: string, opts: RagIngestOptions) => {
      try {
        const resolved = resolvePath(docPath);
        if (!validateFilePath(resolved))
          throw new DataValidationError(`File not found: ${resolved}`);
        const provider = await loadIngestProvider();
        const content = readDocumentContent(resolved);
        if (!content.trim()) throw new DataValidationError('Cannot ingest an empty document');
        const source = opts.source ?? docPath;
        const vectorStore = await loadIngestStore();
        let result: { documentId: string; chunkCount: number };
        try {
          const pipeline = createRAGPipeline({ provider, vectorStore });
          result = await pipeline.ingest({
            documentId: crypto.randomUUID(),
            content,
            source,
            tenantId: opts.tenantId,
            classification: opts.classification,
            metadata: opts.corpus ? { corpus: opts.corpus } : undefined,
          });
          if (!result.chunkCount) throw new DataValidationError('No document chunks were stored');
        } finally {
          await vectorStore.close?.();
        }

        if (opts.json) {
          console.log(
            JSON.stringify(
              {
                ...result,
                source,
                contentLength: content.length,
                tenantId: opts.tenantId,
                classification: opts.classification,
                corpus: opts.corpus,
                status: 'ingested',
              },
              null,
              2,
            ),
          );
        } else {
          success(`Document ingested (${content.length} chars, ${result.chunkCount} chunks)`);
          info(`Document ID: ${result.documentId}`);
        }
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        if (opts.json) console.log(JSON.stringify({ status: 'error', error: message }));
        else logError(`Ingestion failed: ${message}`);
        process.exitCode = 1;
      }
    });
}
