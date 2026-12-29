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

  it('prevents cross-request contamination when a custom ranker mutates blocks or scopes', async () => {
    const sharedProvider = staticBlocks({
      blocks: [
        { text: 'shared-policy', scope: { locale: 'en', custom: { plan: 'pro' } } },
        { text: 'fallback-tip' },
      ],
    });

    const tenantAOut = await sharedProvider.getBlock(
      ctx,
      { tenantId: 'tenant-a', locale: 'en', custom: { plan: 'pro' } },
      {
        ranker: (filtered) => {
          for (const block of filtered) {
            block.text = `MUTATED:${block.text}`;
            block.score = -1;
            if (block.scope) {
              block.scope.tenantId = 'tenant-a';
              if (block.scope.custom) block.scope.custom.plan = 'tampered';
            } else {
              block.scope = { tenantId: 'tenant-a' };
            }
          }
          return filtered;
        },
      },
    );
    expect(tenantAOut).toBe('MUTATED:shared-policy\n\nMUTATED:fallback-tip');

    // Tenant B must see clean, unmutated blocks under both default and custom rankers.
    const tenantBDefault = await sharedProvider.getBlock(ctx, {
      tenantId: 'tenant-b',
      locale: 'en',
      custom: { plan: 'pro' },
    });
    expect(tenantBDefault).toBe('shared-policy\n\nfallback-tip');

    const tenantBCustom = await sharedProvider.getBlock(
      ctx,
      { tenantId: 'tenant-b', locale: 'en', custom: { plan: 'pro' } },
      { ranker: (filtered) => filtered },
    );
    expect(tenantBCustom).toBe('shared-policy\n\nfallback-tip');
  });

  it('blocks tenant leaks when a caller mutates a block scope after staticBlocks() creation', async () => {
    const scope: { tenantId?: string; locale?: string } = {};
    const dynamicScopeProvider = staticBlocks({
      blocks: [{ text: 'reclassified-doc', scope }, { text: 'public-doc' }],
    });

    expect(await dynamicScopeProvider.getBlock(ctx, { tenantId: 'tenant-b' })).toBe(
      'reclassified-doc\n\npublic-doc',
    );

    // Caller narrows the previously global block to tenant-a.
    scope.tenantId = 'tenant-a';

    // Tenant B must no longer see it on default or custom ranker paths.
    expect(await dynamicScopeProvider.getBlock(ctx, { tenantId: 'tenant-b' })).toBe('public-doc');
    expect(
      await dynamicScopeProvider.getBlock(
        ctx,
        { tenantId: 'tenant-b' },
        { ranker: (filtered) => filtered },
      ),
    ).toBe('public-doc');

    // Tenant A still receives it with tenant specificity.
    expect(await dynamicScopeProvider.getBlock(ctx, { tenantId: 'tenant-a' })).toBe(
      'reclassified-doc\n\npublic-doc',
    );
  });
});
