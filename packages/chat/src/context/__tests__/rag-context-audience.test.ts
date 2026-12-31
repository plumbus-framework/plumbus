import { createTestContext, mockAI } from '@plumbus/core/testing';
import { describe, expect, it, vi } from 'vitest';
import { ragContext } from '../rag-context.js';

describe('C10 ragContext audience gating', () => {
  it.each([
    {
      scenario: 'applies the default audience filter',
      options: {},
      filter: { audience: 'partner' },
    },
    {
      scenario: 'skips disabled audience filtering',
      options: { parentChatAudiencePolicy: false },
      filter: undefined,
    },
    {
      scenario: 'honors an explicit filter',
      options: { filter: () => ({ tier: 'internal' }) },
      filter: { tier: 'internal' },
    },
  ])('$scenario', async ({ options, filter }) => {
    const retrieve = vi.fn(async () => []);
    const ctx = createTestContext({ ai: { ...mockAI(), retrieve } });
    const source = ragContext({ corpus: 'help', query: 'q', ...options });

    await source.resolve(ctx, {
      sessionId: 's1',
      ordinal: 0,
      userId: 'u1',
      audience: 'partner',
      locale: 'en',
      applyDefaultAudienceFilter: true,
      signal: AbortSignal.timeout(5000),
      traceId: 't1',
    });

    expect(retrieve).toHaveBeenCalledWith(expect.objectContaining({ filter }));
  });
});
