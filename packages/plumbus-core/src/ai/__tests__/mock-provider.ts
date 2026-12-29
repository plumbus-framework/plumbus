import { vi } from 'vitest';
import type { AIProviderAdapter } from '../provider.js';

export function createMockProvider(overrides?: Partial<AIProviderAdapter>): AIProviderAdapter {
  return {
    name: 'mock',
    complete: vi.fn(async () => ({
      content: '{"result": "test"}',
      model: 'mock-model',
      usage: { inputTokens: 10, outputTokens: 20, totalTokens: 30 },
      finishReason: 'stop',
    })),
    async *stream() {
      yield { type: 'content_delta' as const, delta: 'mock' };
      yield { type: 'done' as const, finishReason: 'stop' };
    },
    embed: vi.fn(async () => ({
      embeddings: [[0.1, 0.2, 0.3]],
      model: 'mock-embed',
      usage: { totalTokens: 5 },
      cost: 0,
    })),
    ...overrides,
  };
}
