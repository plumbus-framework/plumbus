import { describe, expect, it } from 'vitest';
import { createTestContext } from '@plumbus/core/testing';
import { defineVoice } from '../../define/defineVoice.js';
import { createVoiceSessionBudget } from '../../cost/session-budget.js';
import {
  createMockSTTProvider,
  createMockTTSProvider,
  createMockTransportProvider,
} from '../../testing/mock-providers.js';
import { VoiceSessionController } from '../voice-session-controller.js';
import type { VoiceEvent } from '../../types/event.js';

describe('voice session budget integration', () => {
  it('emits session_budget_exceeded when audio input cap is exceeded', async () => {
    const events: VoiceEvent[] = [];
    const voice = defineVoice({
      name: 'budgetVoice',
      access: {},
      transport: { provider: 'websocket' },
      stt: { provider: 'mock-stt' },
      tts: { provider: 'mock-tts' },
      brain: {
        async run() {
          return { text: 'ok' };
        },
      },
    });

    const controller = new VoiceSessionController({
      voice,
      sessionId: 'budget-session',
      ctx: createTestContext(),
      sttProvider: createMockSTTProvider(),
      ttsProvider: createMockTTSProvider(),
      transportProvider: createMockTransportProvider(),
      budget: createVoiceSessionBudget({ maxAudioInputSeconds: 0.01 }),
      onEvent: async (event) => {
        events.push(event);
      },
    });

    await controller.handleAudioChunk(new Uint8Array(32_000), 'pcm16;rate=16000;channels=1');

    expect(events).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          type: 'error',
          code: 'voice.session_budget_exceeded',
        }),
      ]),
    );
  });

  it('emits session_budget_exceeded when STT character cap is exceeded on final transcript', async () => {
    const events: VoiceEvent[] = [];
    const voice = defineVoice({
      name: 'budgetCharsVoice',
      access: {},
      transport: { provider: 'websocket' },
      stt: { provider: 'web-speech' },
      tts: { provider: 'mock-tts' },
      brain: {
        async run() {
          return { text: 'ok' };
        },
      },
    });

    const controller = new VoiceSessionController({
      voice,
      sessionId: 'budget-chars-session',
      ctx: createTestContext(),
      sttProvider: createMockSTTProvider(),
      ttsProvider: createMockTTSProvider(),
      transportProvider: createMockTransportProvider(),
      budget: createVoiceSessionBudget({ maxSttCharacters: 3 }),
      onEvent: async (event) => {
        events.push(event);
      },
    });

    await controller.handleControlMessage({
      type: 'stt.final',
      text: 'this transcript is too long',
    });

    expect(events).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          type: 'error',
          code: 'voice.session_budget_exceeded',
        }),
      ]),
    );
  });

  it('enforces custom check() on decorated budgets created via object spread', async () => {
    const events: VoiceEvent[] = [];
    let sttChunksSent = 0;
    let customCheckCalls = 0;
    const baseBudget = createVoiceSessionBudget({ maxAudioInputSeconds: 60 });
    const decoratedBudget = {
      ...baseBudget,
      check() {
        customCheckCalls += 1;
        return { allowed: false, reason: 'Custom decorated budget denial' };
      },
    };

    const voice = defineVoice({
      name: 'decoratedBudgetVoice',
      access: {},
      transport: { provider: 'websocket', audioFormat: 'pcm16;rate=16000;channels=1' },
      stt: { provider: 'mock-stt' },
      tts: { provider: 'mock-tts' },
      brain: {
        async run() {
          return { text: 'ok' };
        },
      },
    });

    const sttProvider = {
      ...createMockSTTProvider(),
      sendAudio() {
        sttChunksSent += 1;
      },
    };

    const controller = new VoiceSessionController({
      voice,
      sessionId: 'decorated-budget-session',
      ctx: createTestContext(),
      sttProvider,
      ttsProvider: createMockTTSProvider(),
      transportProvider: createMockTransportProvider(),
      budget: decoratedBudget,
      onEvent: async (event) => {
        events.push(event);
      },
    });

    await controller.handleAudioChunk(new Uint8Array(640), 'pcm16;rate=16000;channels=1');

    expect(customCheckCalls).toBe(1);
    expect(sttChunksSent).toBe(0);
    expect(baseBudget.state.audioInputSeconds).toBe(0);
    expect(events).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          type: 'error',
          code: 'voice.session_budget_exceeded',
          message: 'Custom decorated budget denial',
        }),
      ]),
    );
    await controller.dispose();
  });

  it('calls check() and record() on custom budgets and caches wire contentType', async () => {
    const sentContentTypes: Array<string | undefined> = [];
    let checkCalls = 0;
    let recordCalls = 0;
    const legacyBudget = {
      config: { maxAudioInputSeconds: 10 },
      get state() {
        return {
          connectionMinutes: 0,
          participantMinutes: 0,
          audioInputSeconds: 0,
          concurrentStreams: 0,
          sttCharacters: 0,
        };
      },
      check() {
        checkCalls += 1;
        return { allowed: true };
      },
      record() {
        recordCalls += 1;
        return this.state;
      },
    };

    const voice = defineVoice({
      name: 'legacyBudgetVoice',
      access: {},
      transport: { provider: 'websocket', audioFormat: 'pcm16;rate=16000;channels=1' },
      stt: { provider: 'mock-stt' },
      tts: { provider: 'mock-tts' },
      brain: {
        async run() {
          return { text: 'ok' };
        },
      },
    });

    const sttProvider = {
      ...createMockSTTProvider(),
      sendAudio(audio: { chunk: Uint8Array; contentType?: string }) {
        sentContentTypes.push(audio.contentType);
      },
    };

    const controller = new VoiceSessionController({
      voice,
      sessionId: 'legacy-budget-session',
      ctx: createTestContext(),
      sttProvider,
      ttsProvider: createMockTTSProvider(),
      transportProvider: createMockTransportProvider(),
      budget: legacyBudget,
      onEvent: async () => {},
    });

    await controller.handleAudioChunk(new Uint8Array(640), 'pcm16;rate=16000;channels=1');
    await controller.handleAudioChunk(new Uint8Array(640), 'pcm16;rate=16000;channels=1');

    expect(checkCalls).toBe(2);
    expect(recordCalls).toBe(2);
    expect(sentContentTypes).toEqual([
      'pcm16;rate=16000;channels=1',
      'pcm16;rate=16000;channels=1',
    ]);
    await controller.dispose();
  });
});
