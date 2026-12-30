import { createTestContext, mockAI } from '@plumbus/core/testing';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { registerVoicePricing, resetRegisteredVoicePricing } from '../../cost/voice-pricing.js';
import { defineVoice } from '../../define/defineVoice.js';
import type { STTProviderConnectArgs } from '../../providers/base/stt-provider.js';
import {
  createMockSTTProvider,
  createMockTransportProvider,
  createMockTTSProvider,
} from '../../testing/index.js';
import type { VoiceUsageRecord } from '../../types/cost.js';
import type { VoiceEvent } from '../../types/event.js';
import { runVoiceTurn } from '../run-turn.js';
import { VoiceSessionController } from '../voice-session-controller.js';

function meteredVoice() {
  const recordProviderCost = vi.fn(async () => {});
  const checkProviderCostBudget = vi.fn();
  const ctx = createTestContext({
    ai: { ...mockAI(), recordProviderCost, checkProviderCostBudget },
  });
  const run = vi.fn(async () => ({ text: 'Normal reply.' }));
  const voice = defineVoice({
    name: 'meteredVoice',
    access: {},
    transport: { provider: 'livekit', mode: 'continuous', audioFormat: 'pcm16-16k' },
    stt: {
      provider: 'soniox',
      options: {
        backchannelEnabled: true,
        backchannelPauseMs: 30,
        backchannelMinTranscriptChars: 1,
        backchannelPhrases: ['okay'],
      },
    },
    transcript: { maxChars: 10 },
    tts: { provider: 'deepdub', model: 'test-model', responseMode: 'reply' },
    brain: { run },
    onHearingRepair: async () => 'What?',
  });
  return { ctx, voice, run, recordProviderCost, checkProviderCostBudget };
}

describe('STT accounting before transcript acceptance', () => {
  it.each([
    'overlength',
    'connect',
    'finalize',
    'abort',
  ])('records %s usage once and isolates the next turn', async (failure) => {
    const { ctx, voice, run, recordProviderCost } = meteredVoice();
    const abort = new AbortController();
    let seconds = 3;
    const sttProvider = createMockSTTProvider({
      async connect() {
        if (seconds === 3 && failure === 'connect') throw new Error('connection failed');
      },
      async finalize() {
        if (seconds === 3) {
          if (failure === 'abort') abort.abort();
          if (failure !== 'overlength') throw new Error('finalization failed');
          return { text: 'too long for the brain', final: true };
        }
        return { text: 'short', final: true };
      },
      usage: () => [{ provider: 'soniox', kind: 'transcribe', quantity: seconds, unit: 'seconds' }],
    });
    async function turn() {
      const events: VoiceEvent[] = [];
      for await (const event of runVoiceTurn(ctx, {
        voiceDefinition: voice,
        sessionId: 'session',
        input: { projectId: 'trusted' },
        sttProvider,
        ttsProvider: createMockTTSProvider(),
        transportProvider: createMockTransportProvider(),
        abortSignal: seconds === 3 ? abort.signal : undefined,
      }))
        events.push(event);
      return events;
    }
    const events = await turn();
    if (failure !== 'abort') {
      expect(events).toContainEqual(
        expect.objectContaining({
          type: 'turn.failed',
          code: failure === 'overlength' ? 'voice.transcript_invalid' : 'voice.runtime_error',
        }),
      );
    }
    expect(run).not.toHaveBeenCalled();
    expect(recordProviderCost.mock.calls).toMatchObject([
      [
        { mediaUsage: { audioInputSeconds: 3 } },
        { operationName: 'voice.transcribe', projectId: 'trusted' },
      ],
    ]);
    seconds += 2;
    await turn();
    expect(run).toHaveBeenCalledOnce();
    expect(recordProviderCost).toHaveBeenCalledTimes(2);
    expect(recordProviderCost.mock.calls[1]).toMatchObject([
      { mediaUsage: { audioInputSeconds: 2 } },
      { operationName: 'voice.transcribe' },
    ]);
  });

  it.each([
    'supplied',
    'finalized',
    'failed',
    'client provider',
  ])('never bills %s client STT', async (source) => {
    const { ctx, voice, recordProviderCost } = meteredVoice();
    const usage = vi.fn((): VoiceUsageRecord[] => [
      { provider: 'soniox', kind: 'transcribe', quantity: 42, unit: 'seconds' },
    ]);
    for await (const _event of runVoiceTurn(ctx, {
      voiceDefinition: voice,
      sessionId: 'client',
      transcriptSource: source === 'client provider' ? undefined : 'client-stt',
      transcript: source === 'supplied' ? 'too long for the brain' : undefined,
      sttProvider: createMockSTTProvider({
        capabilities: {
          ...createMockSTTProvider().capabilities,
          execution: source === 'client provider' ? 'client' : 'server',
        },
        finalize() {
          if (source === 'failed') throw new Error('STT failed');
          return { text: 'short', final: true };
        },
        usage,
      }),
      ttsProvider: createMockTTSProvider(),
      transportProvider: createMockTransportProvider(),
    })) {
      /* Drain the turn. */
    }
    expect(usage).not.toHaveBeenCalled();
    expect(recordProviderCost).not.toHaveBeenCalled();
  });

  it('records a failed session connection once for concurrent callers', async () => {
    const { ctx, voice, recordProviderCost } = meteredVoice();
    const controller = new VoiceSessionController({
      ctx,
      voice,
      sessionId: 'connect',
      sttProvider: createMockSTTProvider({
        connect() {
          throw new Error('connect failed');
        },
        usage: () => [{ provider: 'soniox', kind: 'transcribe', quantity: 1, unit: 'seconds' }],
      }),
      ttsProvider: createMockTTSProvider(),
      transportProvider: createMockTransportProvider(),
      onEvent() {},
    });
    await expect(Promise.all([controller.hello(), controller.hello()])).rejects.toThrow(
      'connect failed',
    );
    expect(recordProviderCost.mock.calls).toMatchObject([
      [{ mediaUsage: { audioInputSeconds: 1 } }, { operationName: 'voice.transcribe' }],
    ]);
    await controller.dispose();
  });
});

describe('direct speech accounting', () => {
  afterEach(() => {
    vi.useRealTimers();
    resetRegisteredVoicePricing();
  });

  it.each([
    ['voice.backchannel', 'abort'],
    ['voice.replay', 'unmetered abort'],
    ['voice.hearing_repair', 'abort'],
    ['voice.replay', 'unchanged'],
    ['voice.hearing_repair', 'throw'],
    ['voice.replay', 'throw'],
    ['voice.replay', 'success'],
    ['voice.replay', 'unmetered failure'],
    ['voice.hearing_repair', 'denied'],
    ['voice.backchannel', 'denied'],
  ])('meters %s on %s without a second charge on the next reply', async (operationName, outcome) => {
    vi.useFakeTimers();
    registerVoicePricing({
      model: 'test-model',
      operation: 'synthesize',
      unit: 'audioOutputSeconds',
      usdPerUnit: 0.1,
    });
    const { ctx, voice, recordProviderCost, checkProviderCostBudget } = meteredVoice();
    if (outcome === 'denied')
      checkProviderCostBudget.mockImplementationOnce(() => {
        throw new Error('denied');
      });
    let connection: STTProviderConnectArgs | undefined;
    const unmetered = outcome.startsWith('unmetered');
    let seconds = 0;
    const usage = vi.fn((): VoiceUsageRecord[] =>
      seconds === 0 && outcome !== 'unchanged'
        ? []
        : [{ provider: 'deepdub', kind: 'synthesize', quantity: seconds, unit: 'seconds' }],
    );
    const controller = new VoiceSessionController({
      voice,
      ctx,
      sessionId: 'direct',
      brainInput: { projectId: 'trusted' },
      sttProvider: createMockSTTProvider({
        connect(args) {
          connection = args;
        },
      }),
      ttsProvider: createMockTTSProvider({
        async *synthesizeStream(text, _params, signal) {
          if (text === 'Normal reply.') seconds += 2;
          else {
            if (!unmetered && outcome !== 'unchanged') seconds += 0.5;
            if (outcome === 'throw' || outcome === 'unmetered failure')
              throw new Error('synthesis failed');
            if (outcome.endsWith('abort')) {
              if (operationName === 'voice.backchannel')
                await connection?.onTranscript?.({ text: 'resuming', final: false });
              else await controller.bargeIn();
              expect(signal?.aborted).toBe(true);
            }
          }
          yield new Uint8Array([1]);
        },
        usage,
      }),
      transportProvider: createMockTransportProvider(),
      onEvent() {},
    });
    await controller.hello();
    async function speak() {
      if (operationName === 'voice.replay') {
        await controller.handleControlMessage({ type: 'tts.speak', text: 'again' });
      } else if (operationName === 'voice.hearing_repair') {
        await connection?.onTranscript?.({ text: 'unclear', confidence: 0.1, final: true });
        await connection?.onEndpoint?.();
      } else {
        await connection?.onTranscript?.({ text: 'thinking', final: false });
        await controller.handleAudioChunk(new Uint8Array([0, 64, 0, 192]));
        await vi.advanceTimersByTimeAsync(30);
      }
    }
    try {
      if (outcome === 'throw' || outcome === 'unmetered failure')
        await expect(speak()).rejects.toThrow('synthesis failed');
      else await speak();
      expect(checkProviderCostBudget).toHaveBeenCalledExactlyOnceWith({
        estimatedCostUsd: operationName === 'voice.backchannel' ? 0.024 : 0.03,
      });
      expect(usage).toHaveBeenCalledTimes(outcome === 'denied' ? 0 : 1);
      const first =
        unmetered || outcome === 'denied' || outcome === 'unchanged'
          ? []
          : [
              [
                { operation: 'synthesize', cost: 0.05, mediaUsage: { audioOutputSeconds: 0.5 } },
                { operationName, projectId: 'trusted' },
              ],
            ];
      expect(recordProviderCost.mock.calls).toMatchObject(first);
      await connection?.onTranscript?.({ text: 'next', final: true, confidence: 1 });
      await connection?.onEndpoint?.();
      expect(recordProviderCost.mock.calls).toMatchObject([
        ...first,
        [
          { cost: 0.2, mediaUsage: { audioOutputSeconds: 2 } },
          { operationName: 'voice.synthesize' },
        ],
      ]);
    } finally {
      await controller.dispose();
    }
  });
});
