import { createTestContext, describe, expect, it, mockAI } from '@plumbus/core/testing';
import { seedSession } from '../../session/__tests__/session-fixtures.js';
import {
  actionConfirmationEval,
  audienceFilterEval,
  scopeRefusalEval,
} from '../__fixtures__/reference-evaluations.js';
import { runChatEvaluation } from '../run-evaluation.js';

async function expectPassingEvaluation(
  evaluation: Parameters<typeof runChatEvaluation>[0],
  ctx: ReturnType<typeof createTestContext>,
) {
  const session = await seedSession(ctx, evaluation.chat.name);
  const results = await runChatEvaluation(evaluation, ctx, {
    sessionId: session.id,
    audience: 'user',
    locale: 'en',
  });
  expect(results.length).toBeGreaterThan(0);
  expect(results.every((result) => result.passed)).toBe(true);
}

describe('reference chat evaluations', () => {
  it('audienceFilterEval passes offline', async () => {
    const ctx = createTestContext({
      auth: { roles: ['user'] },
      ai: mockAI({
        generate: {
          inScope: true,
          answer: 'ok',
          refusalReason: null,
          citedSources: [],
          requestedAction: null,
        },
      }),
    });
    await expectPassingEvaluation(audienceFilterEval, ctx);
  });

  it('scopeRefusalEval passes offline', async () => {
    const ctx = createTestContext({
      ai: mockAI({
        generate: {
          inScope: false,
          answer: '',
          refusalReason: 'off_topic',
          citedSources: [],
          requestedAction: null,
        },
      }),
    });
    await expectPassingEvaluation(scopeRefusalEval, ctx);
  });

  it('actionConfirmationEval passes offline', async () => {
    const ctx = createTestContext({
      ai: mockAI({
        generate: {
          inScope: true,
          answer: 'done',
          refusalReason: null,
          citedSources: [],
          requestedAction: null,
        },
      }),
    });
    await expectPassingEvaluation(actionConfirmationEval, ctx);
  });
});
