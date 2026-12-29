import { createTestContext, mockAI } from '@plumbus/core/testing';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { registerVoicePricing, resetRegisteredVoicePricing } from '../../cost/voice-pricing.js';
import { defineVoice } from '../../define/defineVoice.js';
import {
  createMockSTTProvider,
  createMockTransportProvider,
  createMockTTSProvider,
} from '../../testing/index.js';
import type { VoiceEvent } from '../../types/event.js';
import { runVoiceTurn } from '../run-turn.js';
import { VoiceSessionController } from '../voice-session-controller.js';

describe('voice turn outcomes', () => {
  it.each([
    'empty',
    'interrupted',
    'cancelled before brain',
    'success',
  ])('reports only the %s streaming outcome', async (outcome) => {
    const abort = new AbortController();
    const events: VoiceEvent[] = [];
    const run = vi.fn(async () => ({ text: outcome === 'empty' ? '   ' : 'Spoken text.' }));
    const voice = defineVoice({
      name: 'streaming',
      access: {},
      transport: { provider: 'websocket' },
      stt: { provider: 'web-speech' },
      tts: { provider: 'mock-tts' },
      brain: { run },
    });
    for await (const event of runVoiceTurn(createTestContext(), {
      sessionId: 'session',
      voiceDefinition: voice,
      transcript: 'Hello',
      sttProvider: createMockSTTProvider(),
      ttsProvider: createMockTTSProvider(),
      transportProvider: createMockTransportProvider(),
      abortSignal: abort.signal,
      onAudioChunk() {
        if (outcome === 'interrupted') abort.abort();
      },
    })) {
      events.push(event);
      if (outcome === 'cancelled before brain' && event.type === 'turn.started') abort.abort();
    }
    if (outcome === 'cancelled before brain') expect(run).not.toHaveBeenCalled();
    const terminal = events.filter(
      (event) =>
        event.type === 'turn.completed' ||
        event.type === 'turn.failed' ||
        (event.type === 'agent.state' && event.state === 'Idle'),
    );
    if (outcome === 'interrupted' || outcome === 'cancelled before brain')
      expect(terminal).toEqual([]);
    else
      expect(terminal).toMatchObject([
        outcome === 'empty'
          ? { type: 'turn.failed', code: 'voice.empty_response' }
          : { type: 'turn.completed' },
        { type: 'agent.state', state: 'Idle' },
      ]);
  });
});

function session(brainInput?: Record<string, unknown>) {
  const events: VoiceEvent[] = [];
  const inputs: unknown[] = [];
  const spoken: string[] = [];
  const checkProviderCostBudget = vi.fn();
  const recordProviderCost = vi.fn(async () => {});
  const ctx = createTestContext({
    ai: { ...mockAI(), checkProviderCostBudget, recordProviderCost },
  });
  let seconds = 0;
  let characters = 0;
  const voice = defineVoice({
    name: 'metered',
    access: {},
    transport: { provider: 'livekit', mode: 'pushToTalk' },
    stt: { provider: 'soniox' },
    tts: { provider: 'openai' },
    brain: {
      async run(_ctx, args) {
        inputs.push(args.input);
        return { text: 'Ten chars.' };
      },
    },
  });
  const controller = new VoiceSessionController({
    voice,
    sessionId: 'session',
    brainInput,
    ctx,
    sttProvider: createMockSTTProvider({
      sendAudio() {
        seconds += 2;
      },
      usage() {
        return [{ provider: 'soniox', kind: 'transcribe', quantity: seconds, unit: 'seconds' }];
      },
    }),
    ttsProvider: createMockTTSProvider({
      capabilities: {
        ...createMockTTSProvider().capabilities,
        id: 'openai',
        knownModels: [
          { id: 'voice-model', displayName: 'Voice', streaming: true, costModelKey: 'test-rate' },
        ],
      },
      async *synthesizeStream(text) {
        spoken.push(text);
        characters += text.length;
        yield new Uint8Array([1]);
      },
      usage() {
        return [
          { provider: 'openai', kind: 'synthesize', quantity: characters, unit: 'characters' },
        ];
      },
    }),
    transportProvider: createMockTransportProvider(),
    onEvent(event) {
      events.push(event);
    },
  });
  async function turn(input?: Record<string, unknown>) {
    await controller.handleAudioChunk(new Uint8Array(320));
    await controller.handleControlMessage({ type: 'stt.final', text: 'hello' });
    await controller.handleControlMessage({ type: 'ptt.up', input });
  }
  async function replay() {
    await controller.handleControlMessage({ type: 'tts.speak', text: '  again  ' });
  }
  return {
    controller,
    turn,
    replay,
    inputs,
    events,
    spoken,
    checkProviderCostBudget,
    recordProviderCost,
  };
}

describe('session billing and server input', () => {
  afterEach(() => resetRegisteredVoicePricing());

  it('isolates cumulative STT and TTS counters across turns and replay', async () => {
    const s = session({ projectId: 'trusted' });
    await s.turn();
    await s.replay();
    await s.turn();
    expect(s.recordProviderCost.mock.calls).toMatchObject([
      [{ mediaUsage: { audioInputSeconds: 2 } }, { operationName: 'voice.transcribe' }],
      [{ mediaUsage: { characters: 10 } }, { operationName: 'voice.synthesize' }],
      [{ mediaUsage: { characters: 5 } }, { operationName: 'voice.replay' }],
      [{ mediaUsage: { audioInputSeconds: 2 } }, { operationName: 'voice.transcribe' }],
      [{ mediaUsage: { characters: 10 } }, { operationName: 'voice.synthesize' }],
    ]);
    await s.controller.dispose();
  });

  it('checks the resolved vendor rate before replay and rejects an exhausted budget without speaking', async () => {
    registerVoicePricing({
      model: 'test-rate',
      operation: 'synthesize',
      unit: 'characters',
      usdPerUnit: 0.01,
    });
    const s = session({ projectId: 'trusted' });
    s.checkProviderCostBudget.mockImplementationOnce(() => {
      throw new Error('private budget info');
    });
    await s.replay();
    expect(s.checkProviderCostBudget).toHaveBeenCalledWith({ estimatedCostUsd: 0.05 });
    expect(s.spoken).toEqual([]);
    expect(s.recordProviderCost).not.toHaveBeenCalled();
    expect(s.events).toMatchObject([{ type: 'error', code: 'voice.session_budget_exceeded' }]);
    expect(JSON.stringify(s.events)).not.toContain('private budget info');
    await s.replay();
    expect(s.spoken).toEqual(['again']);
    expect(s.recordProviderCost.mock.calls).toMatchObject([
      [{ model: 'test-rate', cost: 0.05 }, { operationName: 'voice.replay' }],
    ]);
    await s.controller.dispose();
  });

  it('preserves server brain input and project attribution while accepting extra client fields', async () => {
    const trusted = { projectId: 'server', sessionId: 'room', language: 'en', custom: 'trusted' };
    const s = session(trusted);
    await s.turn({
      projectId: 'other',
      sessionId: 'forged',
      language: 'he',
      custom: 'changed',
      extra: 1,
    });
    expect(s.inputs).toEqual([{ ...trusted, extra: 1 }]);
    expect(s.recordProviderCost.mock.calls).toMatchObject([
      [{}, { projectId: 'server' }],
      [{}, { projectId: 'server' }],
    ]);
    await s.controller.dispose();
  });

  it('does not use client-provided identity when the server supplies none', async () => {
    const s = session();
    await s.turn({
      projectId: 'other',
      sessionId: 'room',
      tenantId: 'tenant',
      userId: 'other',
      extra: 1,
    });
    expect(s.inputs).toEqual([{ extra: 1 }]);
    expect(s.recordProviderCost.mock.calls).toMatchObject([
      [{}, { projectId: undefined }],
      [{}, { projectId: undefined }],
    ]);
    await s.controller.dispose();
  });
});
