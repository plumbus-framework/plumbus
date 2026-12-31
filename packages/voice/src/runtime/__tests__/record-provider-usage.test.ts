import { createTestContext, mockAI } from '@plumbus/core/testing';
import { createMockTTSProvider } from '../../testing/index.js';
import { describe, expect, it, vi } from 'vitest';
import { defineVoice } from '../../define/defineVoice.js';
import { recordDirectUtteranceCost, recordProviderUsage } from '../record-provider-usage.js';

describe('recordProviderUsage', () => {
  const voice = defineVoice({
    name: 'pricedVoice',
    access: {},
    transport: { provider: 'websocket' },
    stt: { provider: 'openai-whisper', model: 'whisper-1' },
    tts: { provider: 'openai', model: 'tts-1', voiceId: 'voice-1' },
    brain: {
      async run() {
        return { text: 'ok' };
      },
    },
  });

  it('tracks cumulative counters by model and provider instance, including resets', async () => {
    const recordProviderCost = vi.fn(async () => {});
    const ctx = createTestContext({ ai: { ...mockAI(), recordProviderCost } });
    let quantities = [5, 8];
    const makeProvider = () =>
      createMockTTSProvider({
        capabilities: { ...createMockTTSProvider().capabilities, usageMode: 'cumulative' },
        usage: () =>
          quantities.map((quantity, i) => ({
            provider: 'custom',
            kind: 'synthesize' as const,
            model: `model-${i}`,
            unit: 'seconds' as const,
            quantity,
          })),
      });
    const provider = makeProvider();
    const args = { sessionId: 'one', turnId: 'first' };
    await recordProviderUsage(ctx, provider, true, args);
    quantities = [5, 10];
    await recordProviderUsage(ctx, provider, true, { ...args, turnId: 'second' });
    quantities = [1, 10];
    await recordProviderUsage(ctx, provider, true, { ...args, turnId: 'third' });
    await recordProviderUsage(ctx, makeProvider(), true, { ...args, sessionId: 'two' });
    expect(recordProviderCost.mock.calls).toMatchObject([
      [{ model: 'model-0', mediaUsage: { audioOutputSeconds: 5 } }, {}],
      [{ model: 'model-1', mediaUsage: { audioOutputSeconds: 8 } }, {}],
      [{ model: 'model-1', mediaUsage: { audioOutputSeconds: 2 } }, {}],
      [{ model: 'model-0', mediaUsage: { audioOutputSeconds: 1 } }, {}],
      [{ model: 'model-0', mediaUsage: { audioOutputSeconds: 1 } }, {}],
      [{ model: 'model-1', mediaUsage: { audioOutputSeconds: 10 } }, {}],
    ]);
  });

  it.each(['custom', 'openai'])('keeps equal incremental reports from %s', async (id) => {
    const recordProviderCost = vi.fn(async () => {});
    const ctx = createTestContext({ ai: { ...mockAI(), recordProviderCost } });
    const provider = createMockTTSProvider({
      capabilities: {
        ...createMockTTSProvider().capabilities,
        usageMode: id === 'openai' ? 'incremental' : undefined,
      },
      usage: () => [{ provider: id, kind: 'synthesize', quantity: 7, unit: 'characters' }],
    });
    for (const turnId of ['first', 'second']) {
      await recordProviderUsage(ctx, provider, true, { sessionId: 'one', turnId });
    }
    expect(recordProviderCost.mock.calls).toMatchObject([
      [{ mediaUsage: { characters: 7 } }, {}],
      [{ mediaUsage: { characters: 7 } }, {}],
    ]);
  });

  it('charges each turn what it added to a running total, and per-turn usage as reported', async () => {
    const run = async (usageIsCumulative: boolean | undefined, totals: number[], id = 'tts') => {
      const recordProviderCost = vi.fn(async (_entry: { mediaUsage?: unknown }) => {});
      let total = 0;
      const provider = {
        ...(usageIsCumulative !== undefined ? { usageIsCumulative } : {}),
        capabilities: { ...createMockTTSProvider().capabilities, id },
        usage: () => [
          {
            provider: id,
            kind: 'synthesize' as const,
            quantity: total,
            unit: 'characters' as const,
            model: 'tts-1',
          },
        ],
      };
      for (const [turn, next] of totals.entries()) {
        total = next;
        // The third turn is not billable: what it used is never charged.
        await recordProviderUsage({ ai: { recordProviderCost } } as never, provider, turn !== 2, {
          sessionId: 's',
          turnId: `t${turn}`,
          tts: voice.tts,
        });
      }
      return recordProviderCost.mock.calls.map(
        ([entry]) => (entry.mediaUsage as { characters: number }).characters,
      );
    };
    // 10, +15, (+5 not billable), +0.3, then the provider reconnects and starts again at 7.
    expect(await run(true, [10, 25, 30, 30.3, 7])).toEqual([10, 15, 0.3, 7]);
    expect(await run(undefined, [10, 10, 10, 12])).toEqual([10, 10, 12]);
    expect(await run(undefined, [10, 25, 30, 31], 'openai')).toEqual([10, 15, 1]);
    expect(await run(false, [10, 10, 10, 12], 'openai')).toEqual([10, 10, 12]);
  });

  it('maps usage models via provider knownModels and threads projectId', async () => {
    const recordProviderCost = vi.fn(async () => {});
    const ctx = { ai: { recordProviderCost } };

    await recordProviderUsage(
      ctx,
      {
        capabilities: {
          id: 'openai-whisper',
          kind: 'stt',
          displayName: 'Whisper',
          credentialSchema: [],
          hosting: 'cloud',
          execution: 'server',
          streaming: false,
          languages: 'multilingual',
          knownModels: [
            {
              id: 'whisper-1',
              displayName: 'Whisper 1',
              streaming: false,
              costModelKey: 'whisper-1',
            },
          ],
        },
        usage() {
          return [
            {
              provider: 'openai-whisper',
              kind: 'transcribe' as const,
              quantity: 12,
              unit: 'seconds' as const,
              model: 'whisper-1',
            },
          ];
        },
      },
      true,
      {
        sessionId: 'session-1',
        turnId: 'turn-1',
        projectId: 'proj-1',
        stt: voice.stt,
      },
    );

    await recordProviderUsage(
      ctx,
      {
        capabilities: {
          id: 'openai',
          kind: 'tts',
          displayName: 'OpenAI',
          credentialSchema: [],
          hosting: 'cloud',
          execution: 'server',
          streaming: true,
          toneSupport: 'none',
          deliveryAxes: [],
          deliveryMode: 'none',
          knownModels: [
            { id: 'tts-1', displayName: 'tts-1', streaming: true, costModelKey: 'tts-1' },
          ],
        },
        usage() {
          return [
            {
              provider: 'openai',
              kind: 'synthesize' as const,
              quantity: 80,
              unit: 'characters' as const,
              model: 'tts-1',
            },
          ];
        },
      },
      true,
      {
        sessionId: 'session-1',
        turnId: 'turn-1',
        projectId: 'proj-1',
        tts: voice.tts,
      },
    );

    expect(recordProviderCost).toHaveBeenCalledTimes(2);
    expect(recordProviderCost).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({
        operation: 'transcribe',
        model: 'whisper-1',
        mediaUsage: { audioInputSeconds: 12 },
      }),
      {
        projectId: 'proj-1',
        serviceArea: 'voice',
        operationName: 'voice.transcribe',
        relatedEntityType: 'InterviewSession',
        relatedEntityId: 'session-1',
      },
    );
    expect(recordProviderCost).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({
        operation: 'synthesize',
        model: 'tts-1',
        mediaUsage: { characters: 80 },
      }),
      {
        projectId: 'proj-1',
        serviceArea: 'voice',
        operationName: 'voice.synthesize',
        relatedEntityType: 'InterviewSession',
        relatedEntityId: 'session-1',
      },
    );
  });
});

describe('recordDirectUtteranceCost', () => {
  it('records auxiliary TTS from character count using the configured model id', async () => {
    const recordProviderCost = vi.fn(async () => {});
    const ctx = { ai: { recordProviderCost } };

    await recordDirectUtteranceCost(ctx, {
      text: 'מהמ',
      projectId: 'proj-9',
      sessionId: 'session-9',
      ttsProvider: createMockTTSProvider(),
      completed: true,
      operationName: 'voice.hearing_repair',
      tts: { provider: 'openai', model: 'tts-1', voiceId: 'v1' },
    });

    expect(recordProviderCost).toHaveBeenCalledWith(
      expect.objectContaining({
        operation: 'synthesize',
        model: 'tts-1',
        mediaUsage: { characters: 3 },
      }),
      {
        projectId: 'proj-9',
        serviceArea: 'voice',
        operationName: 'voice.hearing_repair',
        relatedEntityType: 'InterviewSession',
        relatedEntityId: 'session-9',
      },
    );
  });

  it('accepts voice.backchannel as an auxiliary TTS operation', async () => {
    const recordProviderCost = vi.fn(async () => {});
    const ctx = { ai: { recordProviderCost } };

    await recordDirectUtteranceCost(ctx, {
      text: 'mm-hm',
      projectId: 'proj-9',
      sessionId: 'session-9',
      ttsProvider: createMockTTSProvider(),
      completed: true,
      operationName: 'voice.backchannel',
      tts: { provider: 'openai', model: 'tts-1', voiceId: 'v1' },
    });

    expect(recordProviderCost).toHaveBeenCalledWith(
      expect.objectContaining({
        operation: 'synthesize',
        mediaUsage: { characters: 5 },
      }),
      expect.objectContaining({
        operationName: 'voice.backchannel',
      }),
    );
  });
});
