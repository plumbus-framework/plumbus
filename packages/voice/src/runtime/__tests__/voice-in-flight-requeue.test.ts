import { encodePcm16 } from './pcm-fixtures.js';
import { describe, expect, it, vi } from 'vitest';
import { createVoiceSessionBudget } from '../../cost/session-budget.js';
import { createMockTTSProvider } from '../../testing/index.js';
import { makeContinuousSession } from './continuous-session.js';
import { setTimeout as sleep } from 'node:timers/promises';

describe('VoiceSessionController in-flight speech re-queue', () => {
  it('re-queues an utterance whose endpoint fires while a turn is in flight', async () => {
    const h = await makeContinuousSession();

    h.blockNextTurn();
    await h.emit({ text: 'שאלה ראשונה', final: true });
    const firstTurn = h.endpoint();
    expect(h.controller.turnCount).toBe(1);

    // The user answers while the reply is still being generated/spoken.
    await h.emit({ text: 'תשובה באמצע', final: false });
    await h.emit({ text: 'תשובה באמצע הדיבור', final: true });
    await h.endpoint();
    expect(h.controller.turnCount).toBe(1);

    await h.releaseTurn();
    await firstTurn;

    expect(h.controller.turnCount).toBe(2);
    expect(h.brainTranscripts).toEqual(['שאלה ראשונה', 'תשובה באמצע הדיבור']);
  });

  it('stitches multiple utterances queued during one in-flight turn', async () => {
    const h = await makeContinuousSession();

    h.blockNextTurn();
    await h.emit({ text: 'פתיחה', final: true });
    const firstTurn = h.endpoint();

    await h.emit({ text: 'חלק ראשון', final: true });
    await h.endpoint();
    await h.emit({ text: 'חלק שני', final: true });
    await h.endpoint();

    await h.releaseTurn();
    await firstTurn;

    expect(h.controller.turnCount).toBe(2);
    expect(h.brainTranscripts).toEqual(['פתיחה', 'חלק ראשון חלק שני']);
  });

  it('does not fire an extra turn when nothing arrived mid-turn', async () => {
    const h = await makeContinuousSession();

    await h.emit({ text: 'שקט אחריי', final: true });
    await h.endpoint();

    expect(h.controller.turnCount).toBe(1);
    expect(h.brainTranscripts).toEqual(['שקט אחריי']);
  });

  it('never replays mid-utterance: resumed speech stitches once via its own endpoint', async () => {
    const h = await makeContinuousSession({ endpointGraceMs: 50 });

    h.blockNextTurn();
    await h.emit({ text: 'A', final: true });
    await h.endpoint();
    await sleep(80);
    expect(h.controller.turnCount).toBe(1);

    // 'B' endpoints while the reply is in flight; its grace timer fires mid-turn.
    await h.emit({ text: 'B', final: true });
    await h.endpoint();
    await sleep(80);

    // The user resumes: a new cumulative utterance is open when the turn ends.
    await h.emit({ text: 'C', final: false });
    await h.releaseTurn();
    await sleep(30);

    // Replaying here would snapshot the open utterance and duplicate its
    // overlap ('B C C D'); the utterance's own endpoint must deliver 'B C D'.
    await h.emit({ text: 'C D', final: false });
    await h.endpoint();
    await sleep(80);

    expect(h.controller.turnCount).toBe(2);
    expect(h.brainTranscripts).toEqual(['A', 'B C D']);
  });

  it('replays a closed queued utterance through the grace window after the turn', async () => {
    const h = await makeContinuousSession({ endpointGraceMs: 50 });

    h.blockNextTurn();
    await h.emit({ text: 'A', final: true });
    await h.endpoint();
    await sleep(80);
    expect(h.controller.turnCount).toBe(1);

    await h.emit({ text: 'B', final: true });
    await h.endpoint();
    await sleep(80);
    expect(h.controller.turnCount).toBe(1);

    await h.releaseTurn();
    await sleep(150);

    expect(h.controller.turnCount).toBe(2);
    expect(h.brainTranscripts).toEqual(['A', 'B']);
  });

  it('discards queued speech when the user barges in', async () => {
    const h = await makeContinuousSession();

    h.blockNextTurn();
    await h.emit({ text: 'פתיחה', final: true });
    const firstTurn = h.endpoint();

    // Barge in while the brain is actually blocked. Cancelling before admission
    // skips the brain entirely, so there would be no turn gate to release.
    await vi.waitFor(() => expect(h.brainTranscripts).toEqual(['פתיחה']));
    await h.emit({ text: 'נבלע', final: true });
    await h.endpoint();

    await h.controller.bargeIn();
    await h.releaseTurn();
    await firstTurn.catch(() => {});
    await sleep(20);

    expect(h.controller.turnCount).toBe(1);

    await h.emit({ text: 'חדש', final: true });
    await h.endpoint();

    expect(h.controller.turnCount).toBe(2);
    expect(h.brainTranscripts).toEqual(['פתיחה', 'חדש']);
  });

  it('queues speech from the silence failsafe while a turn is in flight', async () => {
    const h = await makeContinuousSession({ endpointDetection: false, endpointSilenceMs: 30 });

    h.blockNextTurn();
    await h.emit({ text: 'ראשון', final: false });
    await sleep(60);
    expect(h.controller.turnCount).toBe(1);

    await h.emit({ text: 'שני', final: false });
    await sleep(60);
    expect(h.controller.turnCount).toBe(1);

    await h.releaseTurn();
    await sleep(50);

    expect(h.controller.turnCount).toBe(2);
    expect(h.brainTranscripts).toEqual(['ראשון', 'שני']);
  });

  it('records STT budget once per turn including the stitched replay', async () => {
    const budget = createVoiceSessionBudget();
    const record = vi.spyOn(budget, 'record');
    const h = await makeContinuousSession({ budget });

    h.blockNextTurn();
    await h.emit({ text: 'פתיחה', final: true });
    const firstTurn = h.endpoint();

    await h.emit({ text: 'חלק ראשון', final: true });
    await h.endpoint();
    await h.emit({ text: 'חלק שני', final: true });
    await h.endpoint();

    await h.releaseTurn();
    await firstTurn;

    const sttRecords = record.mock.calls
      .map(([usage]) => usage)
      .filter((r) => typeof r.sttCharacters === 'number');
    expect(sttRecords).toEqual([
      { sttCharacters: 'פתיחה'.length },
      { sttCharacters: 'חלק ראשון חלק שני'.length },
    ]);
  });

  it('keeps the deferred fragment across multiple cumulative partials', async () => {
    const h = await makeContinuousSession({ endpointGraceMs: 50 });

    await h.emit({ text: 'part one', final: false });
    await h.endpoint();
    // Server STT partials are cumulative per utterance: each event carries the
    // full utterance-so-far, so a second partial must not clobber the deferred
    // pre-pause fragment.
    await h.emit({ text: 'part', final: false });
    await h.emit({ text: 'part two', final: false });

    await new Promise((resolve) => setTimeout(resolve, 80));
    expect(h.controller.turnCount).toBe(0);

    await h.endpoint();
    await new Promise((resolve) => setTimeout(resolve, 80));
    expect(h.controller.turnCount).toBe(1);
    expect(h.brainTranscripts).toEqual(['part one part two']);
  });
});

describe('VoiceSessionController re-queue during hearing repair', () => {
  async function makeRepairHarness(opts: { ttsFailAfterRelease?: boolean } = {}) {
    const ttsTexts: string[] = [];
    let releaseTts: (() => void) | undefined;
    let blockNextTts = false;
    let repairPromise: Promise<void> | undefined;
    let onListening: (() => Promise<void>) | undefined;
    const session = await makeContinuousSession({
      language: 'he',
      ttsProvider: createMockTTSProvider({
        async *synthesizeStream(text) {
          ttsTexts.push(text);
          if (blockNextTts) {
            blockNextTts = false;
            await new Promise<void>((resolve) => {
              releaseTts = resolve;
            });
            if (opts.ttsFailAfterRelease) {
              throw new Error('tts unavailable');
            }
          }
          yield new Uint8Array([1, 2]);
        },
      }),
      onEvent: async (event) => {
        if (event.type === 'agent.state' && event.state === 'Listening' && onListening) {
          const teardown = onListening;
          onListening = undefined;
          await teardown();
        }
      },
    });

    return {
      ...session,
      ttsTexts,
      armTeardownOnNextListening: (teardown: 'dispose' | 'notifyTransportLost') => {
        onListening = () => session.controller[teardown]();
      },
      // Empty endpoint after speech energy triggers the hearing-repair prompt;
      // the gated TTS keeps the repair in flight. The repair promise is stashed
      // (NOT returned — an async return value would flatten into the pending
      // repair chain and deadlock the caller until the gate is released).
      startRepair: async () => {
        blockNextTts = true;
        await session.controller.handleAudioChunk(encodePcm16([0.5, -0.5, 0.4, -0.4]));
        repairPromise = session.endpoint().catch(() => {});
        await sleep(0);
      },
      awaitRepair: async () => {
        await repairPromise;
        await sleep(30);
      },
      releaseTts: async () => {
        while (!releaseTts) {
          await sleep(5);
        }
        releaseTts();
        releaseTts = undefined;
      },
    };
  }

  it('replays speech that endpointed while a repair prompt was being spoken', async () => {
    const h = await makeRepairHarness();

    await h.startRepair();
    expect(h.ttsTexts.length).toBe(1);

    await h.emit({ text: 'עכשיו שומעים אותי', final: true });
    await h.endpoint();
    expect(h.brainTranscripts).toEqual([]);

    await h.releaseTts();
    await h.awaitRepair();

    expect(h.brainTranscripts).toEqual(['עכשיו שומעים אותי']);
  });

  it.each([
    'dispose',
    'notifyTransportLost',
  ] as const)('does not replay queued speech after %s during a hearing repair', async (teardown) => {
    const h = await makeRepairHarness();

    await h.startRepair();
    expect(h.ttsTexts.length).toBe(1);

    await h.emit({ text: 'זומבי', final: true });
    await h.endpoint();

    await h.controller[teardown]();
    await h.releaseTts();
    await h.awaitRepair();

    expect(h.brainTranscripts).toEqual([]);
  });

  it.each([
    'dispose',
    'notifyTransportLost',
  ] as const)('does not replay queued speech when %s lands during the post-repair state emit', async (teardown) => {
    const h = await makeRepairHarness();

    await h.startRepair();
    await h.emit({ text: 'מרוץ', final: true });
    await h.endpoint();

    // Teardown fires inside the Listening event, after the queued flag was captured.
    h.armTeardownOnNextListening(teardown);
    await h.releaseTts();
    await h.awaitRepair();

    expect(h.brainTranscripts).toEqual([]);
  });

  it('still replays queued speech when the repair prompt TTS fails', async () => {
    const h = await makeRepairHarness({ ttsFailAfterRelease: true });

    await h.startRepair();
    expect(h.ttsTexts.length).toBe(1);

    await h.emit({ text: 'עדיין שומעים אותי', final: true });
    await h.endpoint();
    expect(h.brainTranscripts).toEqual([]);

    await h.releaseTts();
    await h.awaitRepair();

    expect(h.brainTranscripts).toEqual(['עדיין שומעים אותי']);
  });
});
