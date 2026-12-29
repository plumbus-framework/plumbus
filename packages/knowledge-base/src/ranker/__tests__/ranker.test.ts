import { describe, expect, it } from 'vitest';
import { scopeSpecificityRanker } from '../scope-specificity.js';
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
