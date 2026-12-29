import { describe, expect, it } from 'vitest';
import {
  blockMatchesScope,
  matchAndCountSpecificity,
  filterBlocksByScope,
  scopeSpecificityRanker,
} from '../scope-specificity.js';
import { createScopeIndex } from '../scope-index.js';
import { packBlocks } from '../pack-blocks.js';
import type { ScoredBlock } from '../../types/result.js';

describe('scopeSpecificityRanker', () => {
  it('counts custom keys after filtering and breaks ties by score without reordering input', () => {
    const blocks: ScoredBlock[] = [
      { text: 'locale', score: 1, scope: { locale: 'en' } },
      { text: 'tenant', score: 2, scope: { tenantId: 't' } },
      { text: 'specific', score: 0, scope: { custom: { a: 'x', b: 'y' } } },
      { text: 'mismatch', score: 9, scope: { custom: { b: 'z' } } },
    ];
    const ranked = scopeSpecificityRanker(blocks, {
      locale: 'en',
      tenantId: 't',
      custom: { a: 'x', b: 'y' },
    });
    expect(ranked.map((block) => block.text)).toEqual(['specific', 'tenant', 'locale']);
    expect(blocks[0]?.text).toBe('locale');
  });

  it('ranks more specific scope higher', () => {
    const blocks: ScoredBlock[] = [
      { text: 'generic', score: 10 },
      { text: 'specific', score: 1, scope: { audience: 'user', locale: 'en' } },
    ];
    const ranked = scopeSpecificityRanker(blocks, { audience: 'user', locale: 'en' });
    expect(ranked[0]?.text).toBe('specific');
  });

  it('ranks by specificity including custom dims, breaks ties by score desc then insertion order', () => {
    const blocks: ScoredBlock[] = [
      { text: 'global-low', score: 1 },
      { text: 'tie-first', score: 5, scope: { locale: 'en' } },
      { text: 'tie-second', score: 5, scope: { tenantId: 't1' } },
      { text: 'spec1-high', score: 9, scope: { audience: 'user' } },
      { text: 'custom-two', score: 2, scope: { custom: { plan: 'pro', region: 'us' } } },
      {
        text: 'full-match',
        score: 1,
        scope: { tenantId: 't1', locale: 'en', audience: 'user', custom: { plan: 'pro' } },
      },
      { text: 'wrong-custom', score: 99, scope: { custom: { plan: 'free' } } },
      { text: 'wrong-tenant', score: 99, scope: { tenantId: 't2' } },
    ];

    const snapshot = blocks.map((b) => b.text);
    const ranked = scopeSpecificityRanker(blocks, {
      tenantId: 't1',
      locale: 'en',
      audience: 'user',
      custom: { plan: 'pro', region: 'us' },
    });

    // Does not mutate input array
    expect(blocks.map((b) => b.text)).toEqual(snapshot);
    expect(ranked.map((b) => b.text)).toEqual([
      'full-match',
      'custom-two',
      'spec1-high',
      'tie-first',
      'tie-second',
      'global-low',
    ]);
  });

  it('ignores inherited prototype properties on custom scopes', () => {
    const proto = { inherited: 'nope' };
    const custom = Object.create(proto) as Record<string, string>;
    custom.plan = 'pro';

    expect(blockMatchesScope({ custom }, { custom: { plan: 'pro' } })).toBe(true);
    expect(matchAndCountSpecificity({ custom }, { custom: { plan: 'pro' } })).toBe(1);
    expect(
      filterBlocksByScope([{ text: 'ok', score: 1, scope: { custom } }], {
        custom: { plan: 'pro' },
      }),
    ).toHaveLength(1);
  });
});

describe('createScopeIndex', () => {
  it('filters in original insertion order and packs in specificity + score order', () => {
    const blocks: ScoredBlock[] = [
      { text: 'global-first', score: 6 },
      { text: 't1-en', score: 5, scope: { tenantId: 't1', locale: 'en' } },
      { text: 'user-only', score: 4, scope: { audience: 'user' } },
      { text: 't1-en-user', score: 3, scope: { tenantId: 't1', locale: 'en', audience: 'user' } },
      { text: 't2-secret', score: 2, scope: { tenantId: 't2', locale: 'en', audience: 'user' } },
      { text: 'global-last', score: 1 },
    ];
    const index = createScopeIndex(blocks);
    const scope = { tenantId: 't1', locale: 'en', audience: 'user' };

    expect(index.filter(scope).map((b) => b.text)).toEqual([
      'global-first',
      't1-en',
      'user-only',
      't1-en-user',
      'global-last',
    ]);

    expect(index.getPacked(scope)).toBe(
      ['t1-en-user', 't1-en', 'user-only', 'global-first', 'global-last'].join('\n\n'),
    );

    // Budget early exit preserves exact packBlocks output
    expect(index.getPacked(scope, 4)).toBe('t1-en-user');
  });

  it('handles empty block collections', () => {
    const index = createScopeIndex([]);
    expect(index.filter({ tenantId: 't1' })).toEqual([]);
    expect(index.getPacked({ tenantId: 't1' })).toBe('');
  });

  it('returns request-local shallow copies from filter() including cloned scope and custom', () => {
    const blocks: ScoredBlock[] = [
      {
        text: 'shared-doc',
        score: 2,
        scope: { locale: 'en', custom: { tier: 'pro' } },
      },
      { text: 'global-doc', score: 1 },
    ];
    const index = createScopeIndex(blocks);
    const scope = { tenantId: 'tenant-a', locale: 'en', custom: { tier: 'pro' } };

    const first = index.filter(scope);
    expect(first).toHaveLength(2);
    const mutated = first[0];
    if (mutated) {
      mutated.text = 'CONTAMINATED';
      mutated.score = -999;
      if (mutated.scope) {
        mutated.scope.tenantId = 'tenant-a';
        if (mutated.scope.custom) {
          mutated.scope.custom.tier = 'evil';
        }
      }
    }
    if (first[1]) {
      first[1].scope = { tenantId: 'tenant-a' };
    }

    // Tenant B must still observe untouched original blocks in both filter() and getPacked().
    const tenantBScope = { tenantId: 'tenant-b', locale: 'en', custom: { tier: 'pro' } };
    const second = index.filter(tenantBScope);
    expect(second.map((b) => b.text)).toEqual(['shared-doc', 'global-doc']);
    expect(second[0]?.score).toBe(2);
    expect(second[0]?.scope).toEqual({ locale: 'en', custom: { tier: 'pro' } });
    expect(second[1]?.scope).toBeUndefined();
    expect(index.getPacked(tenantBScope)).toBe('shared-doc\n\nglobal-doc');
  });

  it('fails closed on visited buckets when a block scope is narrowed or reassigned, without tracking unvisited buckets', () => {
    const mutableScope: { tenantId?: string; locale?: string; audience?: string } = {};
    const blocks: ScoredBlock[] = [
      { text: 'initially-global', score: 2, scope: mutableScope },
      { text: 'always-global', score: 1 },
    ];
    const index = createScopeIndex(blocks);

    expect(index.getPacked({ tenantId: 'tenant-b' })).toBe('initially-global\n\nalways-global');

    // Narrow the global block to tenant-a after indexing: tenant-b fails closed immediately.
    mutableScope.tenantId = 'tenant-a';
    expect(index.getPacked({ tenantId: 'tenant-b' })).toBe('always-global');
    expect(index.filter({ tenantId: 'tenant-b' }).map((b) => b.text)).toEqual(['always-global']);
    expect(index.getPacked({ tenantId: 'tenant-a' })).toBe('initially-global\n\nalways-global');

    // Reassign tenant-a -> tenant-c and query the NEW scope (tenant-c) FIRST:
    // tenant-c does not visit tenant-a's bucket, so it fails closed rather than seeing the moved block.
    mutableScope.tenantId = 'tenant-c';
    expect(index.getPacked({ tenantId: 'tenant-c' })).toBe('always-global');
    expect(index.filter({ tenantId: 'tenant-c' }).map((b) => b.text)).toEqual(['always-global']);

    // Querying the OLD scope (tenant-a) fails closed immediately with zero leak.
    expect(index.getPacked({ tenantId: 'tenant-a' })).toBe('always-global');
    expect(index.filter({ tenantId: 'tenant-a' }).map((b) => b.text)).toEqual(['always-global']);
  });

  it('prevents leaks on tenant-a immediately after reassigning tenant-a -> tenant-c', () => {
    const mutableScope: { tenantId?: string } = { tenantId: 'tenant-a' };
    const index = createScopeIndex([
      { text: 'tenant-secret', score: 2, scope: mutableScope },
      { text: 'always-global', score: 1 },
    ]);

    expect(index.getPacked({ tenantId: 'tenant-a' })).toBe('tenant-secret\n\nalways-global');

    mutableScope.tenantId = 'tenant-c';

    // Querying tenant-a directly after reassignment never leaks the block.
    expect(index.getPacked({ tenantId: 'tenant-a' })).toBe('always-global');
    expect(index.filter({ tenantId: 'tenant-a' }).map((b) => b.text)).toEqual(['always-global']);
  });

  it('treats null block.scope as unscoped without throwing in filter() or getPacked()', () => {
    const index = createScopeIndex([
      { text: 'null-scoped', score: 2, scope: null as unknown as ScoredBlock['scope'] },
      { text: 'tenant-doc', score: 1, scope: { tenantId: 't1' } },
    ]);

    const filtered = index.filter({ tenantId: 't1' });
    expect(filtered.map((b) => b.text)).toEqual(['null-scoped', 'tenant-doc']);
    expect(filtered[0]?.scope).toBeUndefined();
    expect(index.getPacked({ tenantId: 't1' })).toBe('tenant-doc\n\nnull-scoped');
    expect(index.getPacked({ tenantId: 't2' })).toBe('null-scoped');
  });
});

describe('packBlocks', () => {
  it('packs an empty list with or without a budget', () => {
    expect(packBlocks([])).toBe('');
    expect(packBlocks([], 1)).toBe('');
  });

  it('respects token budget', () => {
    const packed = packBlocks(
      [
        { text: 'first block', score: 1 },
        { text: 'second block that should not fit', score: 1 },
      ],
      5,
    );
    expect(packed).toContain('first');
    expect(packed).not.toContain('second');
  });

  it('joins all when no maxTokens', () => {
    expect(
      packBlocks([
        { text: 'one', score: 1 },
        { text: 'two', score: 1 },
      ]),
    ).toBe('one\n\ntwo');
  });
});
