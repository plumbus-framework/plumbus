import { describe, expect, it } from 'vitest';
import { createTestContext } from '@plumbus/core/testing';
import { staticBlocks } from '../static-blocks.js';
import { KnowledgeError } from '../../internal/knowledge-error.js';

describe('staticBlocks', () => {
  const ctx = createTestContext();
  const provider = staticBlocks({
    blocks: [
      { text: 'user en', scope: { audience: 'user', locale: 'en' } },
      { text: 'admin he', scope: { audience: 'admin', locale: 'he' } },
      { text: 'global' },
    ],
  });

  it('filters by audience and locale', async () => {
    const block = await provider.getBlock(ctx, { audience: 'user', locale: 'en' });
    expect(block).toContain('user en');
    expect(block).not.toContain('admin he');
  });

  it('packs to maxTokens budget', async () => {
    const block = await provider.getBlock(ctx, {}, { maxTokens: 5 });
    expect(block.length).toBeGreaterThan(0);
  });

  it('ignores query', async () => {
    const a = await provider.getBlock(ctx, {}, { query: 'ignored' });
    const b = await provider.getBlock(ctx, {});
    expect(a).toBe(b);
  });

  it('throws tier_not_supported for getTools and search', async () => {
    await expect(provider.getTools?.(ctx, {})).rejects.toThrow(KnowledgeError);
    await expect(provider.search?.(ctx, 'q', {})).rejects.toThrow(/knowledge\.tier_not_supported/);
  });

  it('enforces multi-tenant isolation across indexed buckets and unscoped lookups', async () => {
    const blocks = [];
    for (let i = 0; i < 50; i++) {
      blocks.push({
        text: `tenant-${i}-secret`,
        scope: { tenantId: `tenant-${i}`, locale: 'en', audience: 'user' },
      });
    }
    blocks.push({ text: 'shared-global' });

    const multiTenant = staticBlocks({ blocks });

    for (let i = 0; i < 50; i++) {
      const out = await multiTenant.getBlock(ctx, {
        tenantId: `tenant-${i}`,
        locale: 'en',
        audience: 'user',
      });
      expect(out).toBe(`tenant-${i}-secret\n\nshared-global`);
    }

    expect(await multiTenant.getBlock(ctx, {})).toBe('shared-global');
  });

  it('passes filtered blocks to custom ranker in original insertion order across buckets', async () => {
    const multiScope = staticBlocks({
      blocks: [
        { text: 'first-global' },
        { text: 'second-tenant', scope: { tenantId: 't1' } },
        { text: 'third-other-tenant', scope: { tenantId: 't2' } },
        { text: 'fourth-full', scope: { tenantId: 't1', locale: 'en', audience: 'user' } },
        { text: 'fifth-global' },
      ],
    });

    const out = await multiScope.getBlock(
      ctx,
      { tenantId: 't1', locale: 'en', audience: 'user' },
      { ranker: (filtered) => filtered },
    );
    expect(out).toBe('first-global\n\nsecond-tenant\n\nfourth-full\n\nfifth-global');
  });
});
