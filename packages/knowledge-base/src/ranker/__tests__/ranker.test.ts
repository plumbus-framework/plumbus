import { describe, expect, it } from 'vitest';
import {
  blockMatchesScope,
  countMatchingDimensions,
  filterBlocksByScope,
  scopeSpecificityRanker,
} from '../scope-specificity.js';
import { createScopeIndex } from '../scope-index.js';
import { packBlocks } from '../pack-blocks.js';
import type { ScoredBlock } from '../../types/result.js';

describe('scopeSpecificityRanker', () => {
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
    expect(countMatchingDimensions({ custom }, { custom: { plan: 'pro' } })).toBe(1);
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
});

describe('packBlocks', () => {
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
