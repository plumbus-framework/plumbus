import { encodePcm16 } from './pcm-fixtures.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { VoiceSessionController } from '../voice-session-controller.js';
import { defineVoice } from '../../define/defineVoice.js';
import type { VoiceEvent } from '../../types/event.js';
import type { STTProviderConnectArgs } from '../../providers/base/stt-provider.js';
import {
  createVoiceTestContext,
  createMockSTTProvider,
  createMockTTSProvider,
  createMockTransportProvider,
} from '../../testing/index.js';

const speechChunk = encodePcm16([0.5, -0.5, 0.4, -0.4]);

function createBackchannelVoice(overrides: Record<string, unknown> = {}) {
  return defineVoice({
    name: 'backchannelVoice',
    access: {},
    transport: { provider: 'livekit', mode: 'continuous', audioFormat: 'pcm16-16k' },
    stt: {
      provider: 'mock-stt',
      options: {
        backchannelEnabled: true,
        backchannelPauseMs: 30,
        backchannelMinTranscriptChars: 10,
        backchannelCooldownMs: 0,
        backchannelPhrases: ['מהמ', 'כן'],
        endpointGraceMs: 50,
        ...overrides,
      },
    },
    tts: { provider: 'deepdub', model: 'dd-etts-3.2', voiceId: 'voice-1' },
    brain: {
      async run(_ctx, args) {
        return { text: `brain:${args.transcript ?? ''}` };
      },
    },
  });
}

async function flushMicrotasks(rounds = 8): Promise<void> {
  for (let index = 0; index < rounds; index += 1) {
    await Promise.resolve();
  }
}

async function startBackchannel({
  options,
  waitForStream,
  projectId,
  text = 'אני נולדתי בירושלים וגדלתי שם',
  language,
}: {
  options?: Record<string, unknown>;
  waitForStream?: Promise<void>;
  projectId?: string;
  text?: string;
  language?: string;
} = {}) {
  vi.useFakeTimers();
  const ttsTexts: string[] = [];
  const events: VoiceEvent[] = [];
  const { ctx, recordedCosts } = createVoiceTestContext();
  let connection: STTProviderConnectArgs | undefined;
  const baseProvider = createMockSTTProvider({
    connect(args) {
      connection = args;
    },
  });
  const controller = new VoiceSessionController({
    voice: createBackchannelVoice(options),
    sessionId: 'backchannel',
    ctx,
    brainInput: { language: 'he', projectId },
    sttProvider: {
      ...baseProvider,
      capabilities: { ...baseProvider.capabilities, endpointDetection: true },
    },
    ttsProvider: createMockTTSProvider({
      async *synthesizeStream(text) {
        ttsTexts.push(text);
        if (waitForStream) await waitForStream;
        yield new Uint8Array([1, 2]);
      },
    }),
    transportProvider: createMockTransportProvider(),
    onEvent: async (event) => {
      events.push(event);
    },
  });

  await controller.hello();
  await connection?.onTranscript?.({ text, final: false, language });
  await controller.handleAudioChunk(speechChunk);
  return { controller, ttsTexts, events, recordedCosts, connection };
}

async function pause(ms = 30) {
  await vi.advanceTimersByTimeAsync(ms);
  await flushMicrotasks();
}

describe('voice session backchannel', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.clearAllTimers();
  });

  it('speaks a continuer on a reflective pause without taking a turn', async () => {
    const { controller, ttsTexts, events, recordedCosts } = await startBackchannel({
      projectId: '00000000-0000-4000-a000-000000000001',
    });
    await pause();

    expect(ttsTexts.length).toBe(1);
    expect(['מהמ', 'כן']).toContain(ttsTexts[0]);
    expect(controller.turnCount).toBe(0);
    expect(events.some((event) => event.type === 'assistant.delta')).toBe(false);
    expect(events.some((event) => event.type === 'agent.state' && event.state === 'Playing')).toBe(
      false,
    );
    expect(recordedCosts).toContainEqual(
      expect.objectContaining({
        costContext: expect.objectContaining({ operationName: 'voice.backchannel' }),
      }),
    );

    await controller.dispose();
  });

  it('aborts an in-flight backchannel when the user resumes speaking', async () => {
    let releaseStream: (() => void) | undefined;
    const { controller, ttsTexts, connection } = await startBackchannel({
      waitForStream: new Promise<void>((resolve) => {
        releaseStream = resolve;
      }),
    });
    await pause();
    expect(ttsTexts.length).toBe(1);

    await connection?.onTranscript?.({
      text: 'עם המשפחה שלי',
      final: false,
    });
    releaseStream?.();
    await flushMicrotasks();

    expect(controller.turnCount).toBe(0);
    expect(ttsTexts.length).toBe(1);
    expect(['מהמ', 'כן']).toContain(ttsTexts[0]);

    await controller.dispose();
  });

  it('selects backchannel phrases by detected language', async () => {
    const { controller, ttsTexts } = await startBackchannel({
      options: { backchannelPhrases: { he: ['מהמ'], en: ['mm-hm'] } },
      text: 'I was born in Jerusalem and grew up there',
      language: 'en',
    });
    await pause();
    expect(ttsTexts).toEqual(['mm-hm']);

    await controller.dispose();
  });

  it('does not emit a backchannel while endpoint grace is active', async () => {
    const { controller, ttsTexts, connection } = await startBackchannel();
    void connection?.onEndpoint?.();
    await pause(40);
    expect(ttsTexts).toEqual([]);
    expect(controller.turnCount).toBe(0);

    await controller.dispose();
  });

  it('does not emit when backchannelEnabled is unset', async () => {
    const { controller, ttsTexts } = await startBackchannel({
      options: { backchannelEnabled: undefined },
    });
    await pause();
    expect(ttsTexts).toEqual([]);

    await controller.dispose();
  });

  it.each([
    'dispose',
    'notifyTransportLost',
  ] as const)('does not emit a backchannel after %s', async (teardown) => {
    const { controller, ttsTexts } = await startBackchannel();
    await controller[teardown]();
    await pause();
    expect(ttsTexts).toEqual([]);
    if (teardown === 'notifyTransportLost') await controller.dispose();
  });
});
