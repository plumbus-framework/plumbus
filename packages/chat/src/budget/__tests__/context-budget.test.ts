import { afterEach, describe, expect, it } from 'vitest';
import type { ResolvedContext } from '../../types/context.js';
import { resetTokenCounter, setTokenCounter, trimContextToBudget } from '../context-budget.js';

/** Reference O(N^2) implementation matching the original algorithm for exact parity checks. */
function referenceTrimContextToBudget(
  resolved: ResolvedContext,
  budget: number,
  counter: (text: string) => number,
): ResolvedContext {
  const items = [...resolved.items];
  let total = counter(items.map((i) => JSON.stringify(i.content)).join('\n'));
  if (total <= budget) return resolved;

  const staticItems = items.filter((i) => i.sourceId?.startsWith('static') || !i.score);
  const knowledge = items.filter((i) => !staticItems.includes(i));
  knowledge.sort((a, b) => (a.score ?? 0) - (b.score ?? 0));

  const kept = [...staticItems];
  for (const k of knowledge) {
    const trial = [...kept, k];
    const t = counter(trial.map((i) => JSON.stringify(i.content)).join('\n'));
    if (t <= budget) {
      kept.push(k);
      total = t;
    }
  }

  return {
    items: kept,
    sources: resolved.sources,
    estimatedTokens: total,
  };
}

function makeResolved(
  numStatic: number,
  numKnowledge: number,
  chunkChars: number,
): ResolvedContext {
  const items: ResolvedContext['items'] = [];
  for (let i = 0; i < numStatic; i++) {
    items.push({
      id: `static:${i}`,
      kind: 'text',
      sourceId: `static_${i}`,
      content: 'S'.repeat(chunkChars),
    });
  }
  for (let i = 0; i < numKnowledge; i++) {
    items.push({
      id: `kb:${i}`,
      kind: 'text',
      sourceId: 'kb_src',
      score: ((i * 37) % 100) / 100 + 0.01,
      content: `Chunk ${i}: ${'K'.repeat(chunkChars)}`,
    });
  }
  return { items, sources: ['static', 'kb_src'], estimatedTokens: 0 };
}

afterEach(() => {
  resetTokenCounter();
});

describe('trimContextToBudget', () => {
  it('returns the original resolved object unchanged when within budget', () => {
    const resolved = makeResolved(2, 5, 50);
    const out = trimContextToBudget(resolved, 10_000);
    expect(out).toBe(resolved);
  });

  it('matches reference output bit-for-bit across 50, 200, and 500 knowledge chunks', () => {
    const defaultCounter = (text: string) => Math.ceil(text.length / 4);
    for (const [numKnowledge, budget] of [
      [50, 8000],
      [200, 25_000],
      [500, 60_000],
    ] as const) {
      const resolved = makeResolved(5, numKnowledge, 1000);
      const actual = trimContextToBudget(resolved, budget);
      const expected = referenceTrimContextToBudget(resolved, budget, defaultCounter);
      expect(actual.items.map((i) => i.id)).toEqual(expected.items.map((i) => i.id));
      expect(actual.estimatedTokens).toBe(expected.estimatedTokens);
      expect(actual.sources).toEqual(expected.sources);
    }
  });

  it('handles huge 1,000-chunk context cleanly within budget', () => {
    const resolved = makeResolved(5, 1000, 1000);
    const budget = 30_000;
    const out = trimContextToBudget(resolved, budget);
    expect(out.items.length).toBeGreaterThan(5);
    expect(out.items.length).toBeLessThan(resolved.items.length);
    expect(out.estimatedTokens).toBeLessThanOrEqual(budget);
    // All 5 static items come first.
    expect(out.items.slice(0, 5).map((i) => i.id)).toEqual([
      'static:0',
      'static:1',
      'static:2',
      'static:3',
      'static:4',
    ]);
  });

  it('handles 0-token and tiny budgets smaller than static items identically to reference', () => {
    const defaultCounter = (text: string) => Math.ceil(text.length / 4);
    const resolved = makeResolved(3, 20, 200);
    for (const budget of [0, 1, 10, 50]) {
      const actual = trimContextToBudget(resolved, budget);
      const expected = referenceTrimContextToBudget(resolved, budget, defaultCounter);
      expect(actual.items.map((i) => i.id)).toEqual(expected.items.map((i) => i.id));
      expect(actual.estimatedTokens).toBe(expected.estimatedTokens);
    }
  });

  it('handles empty context and undefined content items identically to reference', () => {
    const defaultCounter = (text: string) => Math.ceil(text.length / 4);
    const empty: ResolvedContext = { items: [], sources: [], estimatedTokens: 0 };
    expect(trimContextToBudget(empty, 0)).toBe(empty);

    const withUndefined: ResolvedContext = {
      items: [
        { id: 's0', kind: 'text', sourceId: 'static_0', content: undefined },
        { id: 'k0', kind: 'text', sourceId: 'kb', score: 0.2, content: 'A'.repeat(100) },
        { id: 'k1', kind: 'text', sourceId: 'kb', score: 0.5, content: undefined },
        { id: 'k2', kind: 'text', sourceId: 'kb', score: 0.8, content: 'B'.repeat(100) },
      ],
      sources: ['static', 'kb'],
      estimatedTokens: 0,
    };
    const actual = trimContextToBudget(withUndefined, 30);
    const expected = referenceTrimContextToBudget(withUndefined, 30, defaultCounter);
    expect(actual.items.map((i) => i.id)).toEqual(expected.items.map((i) => i.id));
    expect(actual.estimatedTokens).toBe(expected.estimatedTokens);
  });

  it('uses custom setTokenCounter accurately and matches reference output', () => {
    // Non-linear custom counter: counts words + newline breaks
    const customCounter = (text: string) =>
      text
        .trim()
        .split(/[\s\n]+/)
        .filter(Boolean).length;
    setTokenCounter(customCounter);

    const resolved: ResolvedContext = {
      items: [
        { id: 'static:0', kind: 'text', sourceId: 'static_0', content: 'always keep these words' },
        { id: 'kb:0', kind: 'text', sourceId: 'kb', score: 0.1, content: 'one two three four' },
        { id: 'kb:1', kind: 'text', sourceId: 'kb', score: 0.2, content: 'five six seven eight' },
        { id: 'kb:2', kind: 'text', sourceId: 'kb', score: 0.3, content: 'nine ten eleven twelve' },
      ],
      sources: ['static', 'kb'],
      estimatedTokens: 0,
    };

    const actual = trimContextToBudget(resolved, 9);
    const expected = referenceTrimContextToBudget(resolved, 9, customCounter);
    expect(actual.items.map((i) => i.id)).toEqual(expected.items.map((i) => i.id));
    expect(actual.estimatedTokens).toBe(expected.estimatedTokens);
    expect(actual.items.map((i) => i.id)).toEqual(['static:0', 'kb:0']);
  });
});
