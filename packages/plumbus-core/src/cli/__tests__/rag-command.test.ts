import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { Command } from 'commander';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { registerRagCommand } from '../commands/rag.js';

describe('plumbus rag ingest', () => {
  let root: string;
  let exitCode: typeof process.exitCode;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'plumbus-rag-'));
    fs.writeFileSync(path.join(root, 'package.json'), '{"type":"module"}');
    fs.writeFileSync(path.join(root, 'doc.txt'), 'Internal guide');
    vi.spyOn(process, 'cwd').mockReturnValue(root);
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(
        Response.json({
          data: [{ embedding: [1, 2] }],
          model: 'text-embedding-3-small',
          usage: { total_tokens: 2 },
        }),
      ),
    );
    vi.stubEnv('AI_PROVIDER', 'openai');
    vi.stubEnv('AI_API_KEY', 'test-only');
    vi.stubEnv('AI_BASE_URL', 'https://private.invalid/v1');
    exitCode = process.exitCode;
    process.exitCode = undefined;
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    process.exitCode = exitCode;
    fs.rmSync(root, { recursive: true, force: true });
  });

  function store(durable: boolean) {
    fs.mkdirSync(path.join(root, 'app/rag'), { recursive: true });
    fs.writeFileSync(
      path.join(root, 'app/rag/index.ts'),
      `
      import { writeFileSync } from 'node:fs';
      export const vectorStore = {
        durable: ${durable},
        async insert(chunks: unknown[]) {
          writeFileSync(new URL('../../stored.json', import.meta.url), JSON.stringify(chunks));
        },
        async search() { return []; },
        async deleteByDocumentId() {},
      };
    `,
    );
  }

  async function ingest(...args: string[]) {
    const program = new Command();
    registerRagCommand(program);
    await program.parseAsync(['rag', 'ingest', 'doc.txt', '--json', ...args], { from: 'user' });
    expect(console.log).toHaveBeenCalledOnce();
    return JSON.parse(vi.mocked(console.log).mock.calls.at(-1)?.[0]);
  }

  it.each(['absent', 'volatile'])('makes no embedding call when the store is %s', async (kind) => {
    if (kind === 'volatile') store(false);
    expect(await ingest()).toMatchObject({
      status: 'error',
      error: expect.stringMatching(/durable/),
    });
    expect(process.exitCode).toBe(1);
    expect(fetch).not.toHaveBeenCalled();
  });

  it('fails without inventing queued work when credentials are missing', async () => {
    vi.stubEnv('AI_API_KEY', undefined);
    store(true);
    expect(await ingest()).toEqual({ status: 'error', error: expect.stringMatching(/apiKey/) });
    expect(process.exitCode).toBe(1);
    expect(fetch).not.toHaveBeenCalled();
  });

  it('rejects another provider before sending its key or the document', async () => {
    vi.stubEnv('AI_PROVIDER', 'anthropic');
    store(true);
    expect(await ingest()).toEqual({ status: 'error', error: expect.stringMatching(/provider/) });
    expect(process.exitCode).toBe(1);
    expect(fetch).not.toHaveBeenCalled();
  });

  it('uses the configured endpoint and reports only chunks persisted by the app', async () => {
    store(true);
    const result = await ingest(
      '--source',
      'guide',
      '--tenant-id',
      'tenant',
      '--classification',
      'internal',
      '--corpus',
      'docs',
    );
    expect(process.exitCode).toBeUndefined();
    expect(fetch).toHaveBeenCalledExactlyOnceWith(
      'https://private.invalid/v1/embeddings',
      expect.objectContaining({
        headers: expect.objectContaining({ Authorization: 'Bearer test-only' }),
      }),
    );
    expect(result).toMatchObject({
      status: 'ingested',
      chunkCount: 1,
      documentId: expect.any(String),
    });
    expect(JSON.parse(fs.readFileSync(path.join(root, 'stored.json'), 'utf8'))).toMatchObject([
      {
        documentId: result.documentId,
        content: 'Internal guide',
        source: 'guide',
        tenantId: 'tenant',
        classification: 'internal',
        metadata: { corpus: 'docs' },
        embedding: [1, 2],
      },
    ]);
  });

  it('honors a private base URL and embedding model from the app config', async () => {
    for (const key of ['AI_PROVIDER', 'AI_API_KEY', 'AI_BASE_URL']) vi.stubEnv(key, undefined);
    fs.mkdirSync(path.join(root, 'config'));
    fs.writeFileSync(
      path.join(root, 'config/app.config.ts'),
      `
      export const config = {
        ai: { provider: 'openai', apiKey: 'test-only', baseUrl: 'https://config.invalid/api/', embeddingModel: 'private-embed' },
      };
    `,
    );
    store(true);
    expect(await ingest()).toMatchObject({ status: 'ingested' });
    expect(fetch).toHaveBeenCalledExactlyOnceWith(
      'https://config.invalid/api/embeddings',
      expect.objectContaining({
        body: JSON.stringify({ model: 'private-embed', input: ['Internal guide'] }),
      }),
    );
  });

  it('fails before embedding with an invalid endpoint', async () => {
    vi.stubEnv('AI_BASE_URL', 'invalid');
    store(true);
    expect(await ingest()).toMatchObject({
      status: 'error',
      error: expect.stringContaining('baseUrl'),
    });
    expect(process.exitCode).toBe(1);
    expect(fetch).not.toHaveBeenCalled();
  });

  it('does not store a partial document when an embedding is missing', async () => {
    fs.writeFileSync(path.join(root, 'doc.txt'), 'a'.repeat(1200));
    store(true);
    expect(await ingest()).toMatchObject({
      status: 'error',
      error: expect.stringContaining('Incomplete embeddings'),
    });
    expect(fs.existsSync(path.join(root, 'stored.json'))).toBe(false);
    expect(process.exitCode).toBe(1);
  });

  it('does not report success on a failed insert', async () => {
    store(true);
    fs.mkdirSync(path.join(root, 'stored.json'));
    expect(await ingest()).toMatchObject({ status: 'error' });
    expect(process.exitCode).toBe(1);
  });
});
