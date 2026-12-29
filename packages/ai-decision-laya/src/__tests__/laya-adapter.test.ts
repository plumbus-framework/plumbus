import { execFileSync } from 'node:child_process';
import { z } from '@plumbus/core/zod';
import { describe, expect, it, vi } from 'vitest';
import { createLayaDecisionAdapter } from '../index.js';
import { hasRoutingIdentity } from '../laya-adapter.js';

const request = {
  state: { text: 'נא לבטל את ההזמנה' },
  questions: {
    cancel: { type: 'probability', instructions: 'Does the user request cancellation?' },
  },
} as const;
const wire = {
  model: 'laya-rl-agent',
  usage: { input_tokens: 90, output_tokens: 0 },
  routing: {
    model: 'multilingual',
    repo: 'convaiinnovations/laya/multilingual',
    reason: 'Hebrew script',
  },
  answers: { cancel: { type: 'noul', noul: 0.8, confidence: 0.8, action: 'execute' } },
};

describe('Laya decision adapter', () => {
  it('routes automatically, retains checkpoint identity, and reports unknown infrastructure cost', async () => {
    const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(Response.json(wire));
    const result = await createLayaDecisionAdapter({
      baseUrl: 'http://localhost:8080/v1',
      apiKey: 'key',
      fetch,
    }).decide(request);
    expect(JSON.parse(String(fetch.mock.calls[0]?.[1]?.body))).not.toHaveProperty('model');
    expect(result).toMatchObject({
      provider: 'laya',
      routing: wire.routing,
      cost: null,
      costAvailable: false,
    });
    expect(result.answers.cancel).toEqual({
      type: 'probability',
      probability: 0.8,
      confidence: 0.8,
    });
  });

  it('passes explicit checkpoint/language overrides and an operator cost estimate', async () => {
    const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(Response.json(wire));
    const adapter = createLayaDecisionAdapter({
      baseUrl: 'http://localhost:8080/v1',
      model: 'english',
      language: 'he',
      costPerRequestUsd: 0.001,
      fetch,
    });
    const result = await adapter.decide({ ...request, model: 'multilingual' });
    expect(JSON.parse(String(fetch.mock.calls[0]?.[1]?.body))).toMatchObject({
      model: 'multilingual',
      lang: 'he',
    });
    expect(result).toMatchObject({ cost: 0.001, costAvailable: true });
  });

  it('fails on an unavailable service', async () => {
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockRejectedValue(new Error('connection refused'));
    await expect(
      createLayaDecisionAdapter({ baseUrl: 'http://localhost:8080/v1', fetch }).decide(request),
    ).rejects.toMatchObject({ kind: 'network', provider: 'laya' });
  });

  it('rejects invalid provider answers', async () => {
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValue(
        Response.json({ ...wire, answers: { cancel: { type: 'noul', noul: 2 } } }),
      );
    await expect(
      createLayaDecisionAdapter({ baseUrl: 'http://localhost:8080/v1', fetch }).decide(request),
    ).rejects.toMatchObject({ kind: 'invalid_response' });
  });

  it('rejects invalid local pricing and endpoint configuration', () => {
    expect(() => createLayaDecisionAdapter({ baseUrl: 'file:///socket' })).toThrow();
    expect(() =>
      createLayaDecisionAdapter({ baseUrl: 'http://localhost/v1', costPerRequestUsd: -1 }),
    ).toThrow();
  });

  describe('routing identity validation parity and bad conditions', () => {
    const zodRoutingCheck = z.object({ routing: z.object({}) });

    it.each<[string, unknown, boolean]>([
      ['valid routing object', { routing: wire.routing }, true],
      ['empty routing object', { routing: {} }, true],
      ['null-prototype routing object', { routing: Object.create(null) }, true],
      ['missing routing key', {}, false],
      ['undefined routing', { routing: undefined }, false],
      ['null routing', { routing: null }, false],
      ['array routing', { routing: [] }, false],
      ['non-empty array routing', { routing: ['multilingual'] }, false],
      ['string primitive routing', { routing: 'multilingual' }, false],
      ['number primitive routing', { routing: 42 }, false],
      ['boolean primitive routing', { routing: true }, false],
      ['Date routing', { routing: new Date() }, false],
      ['Map routing', { routing: new Map() }, false],
      ['Set routing', { routing: new Set() }, false],
      ['Promise routing', { routing: Promise.resolve({}) }, false],
      ['null outer value', null, false],
      ['undefined outer value', undefined, false],
      ['array outer value', [], false],
      ['primitive outer value', 'routing', false],
    ])('matches Zod z.object({ routing: z.object({}) }) for %s', (_label, candidate, expected) => {
      expect(hasRoutingIdentity(candidate)).toBe(expected);
      expect(hasRoutingIdentity(candidate)).toBe(zodRoutingCheck.safeParse(candidate).success);
    });

    it('rejects missing routing while preserving model, usage, and configured cost', async () => {
      const { routing: _omitted, ...withoutRouting } = wire;
      const fetch = vi
        .fn<typeof globalThis.fetch>()
        .mockResolvedValue(Response.json(withoutRouting));
      await expect(
        createLayaDecisionAdapter({
          baseUrl: 'http://localhost:8080/v1',
          costPerRequestUsd: 0.002,
          fetch,
        }).decide(request),
      ).rejects.toMatchObject({
        kind: 'invalid_response',
        provider: 'laya',
        message: 'Laya response is missing checkpoint routing identity',
        model: 'laya-rl-agent',
        usage: { inputTokens: 90, outputTokens: 0, totalTokens: 90 },
        cost: 0.002,
      });
    });

    it.each<[string, unknown]>([
      ['null', null],
      ['array', []],
      ['string primitive', 'multilingual'],
      ['number primitive', 123],
      ['boolean primitive', true],
    ])('rejects %s routing in wire response while preserving billing metadata', async (_label, badRouting) => {
      const fetch = vi
        .fn<typeof globalThis.fetch>()
        .mockResolvedValue(Response.json({ ...wire, routing: badRouting }));
      await expect(
        createLayaDecisionAdapter({
          baseUrl: 'http://localhost:8080/v1',
          costPerRequestUsd: 0.003,
          fetch,
        }).decide(request),
      ).rejects.toMatchObject({
        kind: 'invalid_response',
        provider: 'laya',
        model: 'laya-rl-agent',
        usage: { inputTokens: 90, outputTokens: 0, totalTokens: 90 },
        cost: 0.003,
      });
    });

    it('preserves model, usage, and configured cost when provider answers fail validation', async () => {
      const fetch = vi
        .fn<typeof globalThis.fetch>()
        .mockResolvedValue(
          Response.json({ ...wire, answers: { cancel: { type: 'noul', noul: 2 } } }),
        );
      await expect(
        createLayaDecisionAdapter({
          baseUrl: 'http://localhost:8080/v1',
          costPerRequestUsd: 0.005,
          fetch,
        }).decide(request),
      ).rejects.toMatchObject({
        kind: 'invalid_response',
        provider: 'laya',
        model: 'laya-rl-agent',
        usage: { inputTokens: 90, outputTokens: 0, totalTokens: 90 },
        cost: 0.005,
      });
    });
  });

  // The subprocess runs the whole Python suite, including HTTP server shutdowns.
  // Let its own deadline report failures before Vitest's outer timeout fires.
  it('passes the Python service contract tests without downloading models', () => {
    execFileSync(
      'python3',
      ['-B', '-m', 'unittest', 'discover', '-s', 'service', '-p', 'test_*.py'],
      { cwd: new URL('../..', import.meta.url), timeout: 20_000, stdio: 'pipe' },
    );
  }, 25_000);
});
