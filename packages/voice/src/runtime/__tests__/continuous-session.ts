import { setTimeout as sleep } from 'node:timers/promises';
import { createTestContext } from '@plumbus/core/testing';
import type { VoiceSessionBudget } from '../../cost/session-budget.js';
import { defineVoice } from '../../define/defineVoice.js';
import type { VoiceEvent } from '../../types/event.js';
import type {
  STTProviderConnectArgs,
  STTProviderTranscriptEvent,
} from '../../providers/base/stt-provider.js';
import { VoiceSessionController } from '../voice-session-controller.js';
import {
  createMockSTTProvider,
  createMockTTSProvider,
  createMockTransportProvider,
} from '../../testing/index.js';

export async function makeContinuousSession(
  opts: {
    endpointGraceMs?: number;
    endpointDetection?: boolean;
    endpointSilenceMs?: number;
    budget?: VoiceSessionBudget;
    language?: string;
    enableInputNormalization?: boolean;
    ttsProvider?: ReturnType<typeof createMockTTSProvider>;
    onEvent?: (event: VoiceEvent) => Promise<void>;
  } = {},
) {
  const brainTranscripts: string[] = [];
  const events: VoiceEvent[] = [];
  let connection: STTProviderConnectArgs | undefined;
  let blockNext = false;
  let release: (() => void) | undefined;

  const sttOptions: Record<string, unknown> = { endpointSilenceMs: opts.endpointSilenceMs ?? 0 };
  if (typeof opts.endpointGraceMs === 'number') {
    sttOptions.endpointGraceMs = opts.endpointGraceMs;
  }

  if (opts.enableInputNormalization !== undefined) {
    sttOptions.enableInputNormalization = opts.enableInputNormalization;
  }

  const voice = defineVoice({
    name: 'continuousVoice',
    access: {},
    transport: { provider: 'livekit', mode: 'continuous', audioFormat: 'pcm16-16k' },
    stt: { provider: 'mock-stt', options: sttOptions },
    tts: { provider: 'mock-tts' },
    brain: {
      async run(_ctx, args) {
        brainTranscripts.push(args.transcript ?? '');
        if (blockNext) {
          blockNext = false;
          await new Promise<void>((resolve) => {
            release = resolve;
          });
        }
        return { text: 'reply' };
      },
    },
  });

  const baseProvider = createMockSTTProvider({
    connect(args) {
      connection = args;
    },
  });
  const sttProvider =
    (opts.endpointDetection ?? true)
      ? {
          ...baseProvider,
          capabilities: { ...baseProvider.capabilities, endpointDetection: true },
        }
      : baseProvider;

  const controller = new VoiceSessionController({
    voice,
    sessionId: 'continuous-session',
    brainInput: opts.language ? { language: opts.language } : undefined,
    ctx: createTestContext(),
    sttProvider,
    ttsProvider: opts.ttsProvider ?? createMockTTSProvider(),
    transportProvider: createMockTransportProvider(),
    budget: opts.budget,
    onEvent: async (event) => {
      events.push(event);
      if (opts.onEvent) await opts.onEvent(event);
    },
  });

  await controller.hello();

  return {
    controller,
    brainTranscripts,
    events,
    releaseTurn: async () => {
      // Wait for the blocked turn to arm the release gate.
      while (!release) await sleep(5);
      release();
      release = undefined;
    },
    blockNextTurn: () => {
      blockNext = true;
    },
    emit: async (event: STTProviderTranscriptEvent) => {
      await connection?.onTranscript?.(event);
    },
    endpoint: async () => {
      await connection?.onEndpoint?.();
    },
  };
}
