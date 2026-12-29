import { describe, expect, it, vi } from 'vitest';
import { VoiceSessionController } from '../voice-session-controller.js';
import { defineVoice } from '../../define/defineVoice.js';
import { createTestContext } from '@plumbus/core/testing';
import {
  createMockSTTProvider,
  createMockTTSProvider,
  createMockTransportProvider,
} from '../../testing/index.js';

describe('voice session barge-in', () => {
  it('emits turn.interrupted and aborts in-flight synthesis', async () => {
    const events: Array<{ type: string }> = [];
    const ttsProvider = createMockTTSProvider({
      async *synthesizeStream() {
        await new Promise((resolve) => setTimeout(resolve, 50));
        yield new Uint8Array([1]);
      },
      abortAll() {
        events.push({ type: 'tts.aborted' });
      },
    });

    const voice = defineVoice({
      name: 'continuousVoice',
      access: {},
      transport: { provider: 'livekit', mode: 'pushToTalk' },
      stt: { provider: 'mock-stt' },
      tts: { provider: 'mock-tts' },
      brain: {
        async run(_ctx, args) {
          args.onAssistantDelta?.('Long response chunk');
          return { text: 'Long response chunk' };
        },
      },
    });

    const controller = new VoiceSessionController({
      voice,
      sessionId: 'session-barge',
      ctx: createTestContext(),
      sttProvider: createMockSTTProvider(),
      ttsProvider,
      transportProvider: createMockTransportProvider(),
      onEvent: async (event) => {
        events.push({ type: event.type });
      },
    });

    await controller.handleControlMessage({ type: 'stt.final', text: 'hello there' });
    const turnPromise = controller.runTurn();
    await new Promise((resolve) => setTimeout(resolve, 5));
    await controller.bargeIn();
    await turnPromise;

    expect(events.some((event) => event.type === 'turn.interrupted')).toBe(true);
    expect(events.some((event) => event.type === 'tts.aborted')).toBe(true);
  });

  it('does not truncate Turn 2 audio when Turn 1 bargeIn has an asynchronous abortAll', async () => {
    let generation = 0;
    const framesByTurn = new Map<number, number>();
    let firstFrameBlocked!: () => void;
    const turn1Publishing = new Promise<void>((resolve) => {
      firstFrameBlocked = resolve;
    });
    let releaseTurn1Frame!: () => void;
    const turn1FrameGate = new Promise<void>((resolve) => {
      releaseTurn1Frame = resolve;
    });
    let abortAllEntered!: () => void;
    const abortAllStarted = new Promise<void>((resolve) => {
      abortAllEntered = resolve;
    });
    let releaseAbortAll!: () => void;
    const abortAllGate = new Promise<void>((resolve) => {
      releaseAbortAll = resolve;
    });
    let turn2Frame1Blocked!: () => void;
    const turn2Publishing = new Promise<void>((resolve) => {
      turn2Frame1Blocked = resolve;
    });
    let releaseTurn2Frame!: () => void;
    const turn2FrameGate = new Promise<void>((resolve) => {
      releaseTurn2Frame = resolve;
    });

    const resetAudioOutput = vi.fn(() => {
      generation += 1;
    });

    const transportProvider = createMockTransportProvider({
      resetAudioOutput,
      async publishAudio(audio) {
        const turnTag = audio[0] ?? 0;
        const myGeneration = generation;
        for (let frame = 1; frame <= 10; frame += 1) {
          if (myGeneration !== generation) return;
          framesByTurn.set(turnTag, (framesByTurn.get(turnTag) ?? 0) + 1);
          if (turnTag === 1 && frame === 1) {
            firstFrameBlocked();
            await turn1FrameGate;
          } else if (turnTag === 2 && frame === 1) {
            turn2Frame1Blocked();
            await turn2FrameGate;
          }
        }
      },
    });

    let synthTurn = 0;
    const ttsProvider = createMockTTSProvider({
      async *synthesizeStream() {
        const tag = ++synthTurn;
        yield Uint8Array.from([tag]);
      },
      async abortAll() {
        abortAllEntered();
        await abortAllGate;
      },
    });

    const voice = defineVoice({
      name: 'asyncBargeStreamingVoice',
      access: {},
      transport: { provider: 'livekit', mode: 'pushToTalk' },
      stt: { provider: 'mock-stt' },
      tts: { provider: 'mock-tts' },
      brain: {
        async run(_ctx, args) {
          const text = `Reply to ${args.transcript}.`;
          args.onAssistantDelta?.(text);
          return { text };
        },
      },
    });

    const controller = new VoiceSessionController({
      voice,
      sessionId: 'session-async-barge-streaming',
      ctx: createTestContext(),
      sttProvider: createMockSTTProvider(),
      ttsProvider,
      transportProvider,
      onEvent: () => {},
    });

    // Turn 1 starts publishing and blocks on frame 1 of 10.
    await controller.handleControlMessage({ type: 'stt.final', text: 'first' });
    const turn1Promise = controller.runTurn();
    await turn1Publishing;

    // Barge-in starts, resets Turn 1 synchronously, and pauses inside async abortAll().
    const bargePromise = controller.bargeIn();
    await abortAllStarted;
    await turn1Promise;
    releaseTurn1Frame();
    await new Promise((r) => setTimeout(r, 10));
    expect(framesByTurn.get(1)).toBe(1);
    expect(resetAudioOutput).toHaveBeenCalledTimes(1);

    // Turn 2 starts publishing BEFORE Turn 1's abortAll() resolves.
    await controller.handleControlMessage({ type: 'stt.final', text: 'second' });
    const turn2Promise = controller.runTurn();
    await turn2Publishing;

    // Turn 1's delayed abortAll() finishes right in the middle of Turn 2's publish loop!
    releaseAbortAll();
    await bargePromise;

    // Turn 2 must NOT have been reset or had its session state overwritten.
    expect(controller.session.state).toBe('Playing');
    releaseTurn2Frame();
    await turn2Promise;

    expect(framesByTurn.get(2)).toBe(10);
    expect(resetAudioOutput).toHaveBeenCalledTimes(1);
  });

  it('resets non-streaming (reply mode) outbound audio immediately on bargeIn without truncating Turn 2', async () => {
    let generation = 0;
    const framesByTurn = new Map<number, number>();
    let firstFrameBlocked!: () => void;
    const turn1Publishing = new Promise<void>((resolve) => {
      firstFrameBlocked = resolve;
    });
    let releaseTurn1Frame!: () => void;
    const turn1FrameGate = new Promise<void>((resolve) => {
      releaseTurn1Frame = resolve;
    });
    let abortAllEntered!: () => void;
    const abortAllStarted = new Promise<void>((resolve) => {
      abortAllEntered = resolve;
    });
    let releaseAbortAll!: () => void;
    const abortAllGate = new Promise<void>((resolve) => {
      releaseAbortAll = resolve;
    });
    let turn2Frame1Blocked!: () => void;
    const turn2Publishing = new Promise<void>((resolve) => {
      turn2Frame1Blocked = resolve;
    });
    let releaseTurn2Frame!: () => void;
    const turn2FrameGate = new Promise<void>((resolve) => {
      releaseTurn2Frame = resolve;
    });

    const resetAudioOutput = vi.fn(() => {
      generation += 1;
    });

    const transportProvider = createMockTransportProvider({
      resetAudioOutput,
      async publishAudio(audio) {
        const turnTag = audio[0] ?? 0;
        const myGeneration = generation;
        for (let frame = 1; frame <= 10; frame += 1) {
          if (myGeneration !== generation) return;
          framesByTurn.set(turnTag, (framesByTurn.get(turnTag) ?? 0) + 1);
          if (turnTag === 1 && frame === 1) {
            firstFrameBlocked();
            await turn1FrameGate;
          } else if (turnTag === 2 && frame === 1) {
            turn2Frame1Blocked();
            await turn2FrameGate;
          }
        }
      },
    });

    let synthTurn = 0;
    const ttsProvider = createMockTTSProvider({
      async *synthesizeStream() {
        const tag = ++synthTurn;
        yield Uint8Array.from([tag]);
      },
      async abortAll() {
        abortAllEntered();
        await abortAllGate;
      },
    });

    const voice = defineVoice({
      name: 'asyncBargeReplyVoice',
      access: {},
      transport: { provider: 'livekit', mode: 'pushToTalk' },
      stt: { provider: 'mock-stt' },
      tts: { provider: 'mock-tts', responseMode: 'reply' },
      brain: {
        async run(_ctx, args) {
          return { text: `Reply to ${args.transcript}.` };
        },
      },
    });

    const controller = new VoiceSessionController({
      voice,
      sessionId: 'session-async-barge-reply',
      ctx: createTestContext(),
      sttProvider: createMockSTTProvider(),
      ttsProvider,
      transportProvider,
      onEvent: () => {},
    });

    await controller.handleControlMessage({ type: 'stt.final', text: 'first' });
    const turn1Promise = controller.runTurn();
    await turn1Publishing;

    const bargePromise = controller.bargeIn();
    await abortAllStarted;

    // Even before abortAll() resolves, Turn 1's outbound audio was already reset immediately.
    expect(resetAudioOutput).toHaveBeenCalledTimes(1);
    releaseTurn1Frame();
    await turn1Promise;
    expect(framesByTurn.get(1)).toBe(1);

    // Turn 2 publishes while Turn 1's abortAll() resolves mid-stream.
    await controller.handleControlMessage({ type: 'stt.final', text: 'second' });
    const turn2Promise = controller.runTurn();
    await turn2Publishing;

    releaseAbortAll();
    await bargePromise;

    releaseTurn2Frame();
    await turn2Promise;

    expect(framesByTurn.get(2)).toBe(10);
    expect(resetAudioOutput).toHaveBeenCalledTimes(1);
  });

  it('publishes zero bytes after reset when bargeIn triggers during onAudioChunk in reply mode', async () => {
    let resetOccurred = false;
    let publishedBytesTotal = 0;
    let publishedBytesAfterReset = 0;
    const resetAudioOutput = vi.fn(() => {
      resetOccurred = true;
    });
    const publishAudio = vi.fn(async (audio: Uint8Array) => {
      publishedBytesTotal += audio.byteLength;
      if (resetOccurred) {
        publishedBytesAfterReset += audio.byteLength;
      }
    });

    const transportProvider = createMockTransportProvider({
      resetAudioOutput,
      publishAudio,
    });

    const ttsProvider = createMockTTSProvider({
      async *synthesizeStream() {
        yield Uint8Array.from([1, 2, 3, 4]);
        yield Uint8Array.from([5, 6, 7, 8]);
      },
    });

    const voice = defineVoice({
      name: 'bargeDuringOnAudioChunkReplyVoice',
      access: {},
      transport: { provider: 'livekit', mode: 'pushToTalk' },
      stt: { provider: 'mock-stt' },
      tts: { provider: 'mock-tts', responseMode: 'reply' },
      brain: {
        async run(_ctx, args) {
          return { text: `Reply to ${args.transcript}.` };
        },
      },
    });

    let controller!: VoiceSessionController;
    controller = new VoiceSessionController({
      voice,
      sessionId: 'session-barge-during-on-audio-chunk-reply',
      ctx: createTestContext(),
      sttProvider: createMockSTTProvider(),
      ttsProvider,
      transportProvider,
      onEvent: () => {},
      onAudioChunk: async () => {
        await controller.bargeIn();
      },
    });

    await controller.handleControlMessage({ type: 'stt.final', text: 'interrupt me' });
    await controller.runTurn();

    expect(resetAudioOutput).toHaveBeenCalledTimes(1);
    expect(publishAudio).not.toHaveBeenCalled();
    expect(publishedBytesAfterReset).toBe(0);
    expect(publishedBytesTotal).toBe(0);
  });
});
