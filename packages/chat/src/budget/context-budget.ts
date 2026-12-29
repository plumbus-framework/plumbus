import type { ResolvedContext } from '../types/context.js';

const defaultTokenCounter = (text: string): number => Math.ceil(text.length / 4);

let tokenCounter: (text: string) => number = defaultTokenCounter;

export function setTokenCounter(fn: (text: string) => number): void {
  tokenCounter = fn;
}

export function resetTokenCounter(): void {
  tokenCounter = defaultTokenCounter;
}

export function trimContextToBudget(resolved: ResolvedContext, budget: number): ResolvedContext {
  const items = resolved.items;
  const len = items.length;
  const serialized = new Array<string>(len);
  const usingDefaultCounter = tokenCounter === defaultTokenCounter;

  let allChars = 0;
  for (let i = 0; i < len; i++) {
    const s = JSON.stringify(items[i]?.content) ?? '';
    serialized[i] = s;
    if (usingDefaultCounter) {
      allChars += s.length + (i > 0 ? 1 : 0);
    }
  }

  let total = usingDefaultCounter ? Math.ceil(allChars / 4) : tokenCounter(serialized.join('\n'));
  if (total <= budget) return resolved;

  const staticIndices: number[] = [];
  const knowledgeIndices: number[] = [];
  for (let i = 0; i < len; i++) {
    const item = items[i];
    if (item && (item.sourceId?.startsWith('static') || !item.score)) {
      staticIndices.push(i);
    } else if (item) {
      knowledgeIndices.push(i);
    }
  }

  knowledgeIndices.sort((a, b) => (items[a]?.score ?? 0) - (items[b]?.score ?? 0));

  const kept: (typeof items)[number][] = [];

  if (usingDefaultCounter) {
    let keptChars = 0;
    for (const idx of staticIndices) {
      const item = items[idx];
      const s = serialized[idx];
      if (!item || s === undefined) continue;
      kept.push(item);
      keptChars += s.length + (kept.length > 1 ? 1 : 0);
    }
    for (const idx of knowledgeIndices) {
      const item = items[idx];
      const s = serialized[idx];
      if (!item || s === undefined) continue;
      const candidateChars = keptChars + s.length + (kept.length > 0 ? 1 : 0);
      const t = Math.ceil(candidateChars / 4);
      if (t <= budget) {
        kept.push(item);
        keptChars = candidateChars;
        total = t;
      }
    }
  } else {
    const keptParts: string[] = [];
    for (const idx of staticIndices) {
      const item = items[idx];
      const s = serialized[idx];
      if (!item || s === undefined) continue;
      kept.push(item);
      keptParts.push(s);
    }
    let keptText = keptParts.join('\n');
    for (const idx of knowledgeIndices) {
      const item = items[idx];
      const s = serialized[idx];
      if (!item || s === undefined) continue;
      const candidateText = kept.length > 0 ? `${keptText}\n${s}` : s;
      const t = tokenCounter(candidateText);
      if (t <= budget) {
        kept.push(item);
        keptText = candidateText;
        total = t;
      }
    }
  }

  return {
    items: kept,
    sources: resolved.sources,
    estimatedTokens: total,
  };
}
