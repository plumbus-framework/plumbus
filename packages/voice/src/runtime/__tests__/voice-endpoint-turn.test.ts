import { describe, expect, it } from 'vitest';
import { makeContinuousSession } from './continuous-session.js';

async function makeServerSttHarness(
  endpointSilenceMs = 10_000,
  opts: { endpointDetection?: boolean; endpointGraceMs?: number } = {},
) {
  const session = await makeContinuousSession({
    endpointSilenceMs,
    endpointDetection: opts.endpointDetection ?? false,
    endpointGraceMs: opts.endpointGraceMs,
  });
  return {
    ...session,
    get sttFinals() {
      return session.events
        .filter((event) => event.type === 'stt.final')
        .map((event) => event.text);
    },
  };
}

describe('VoiceSessionController server STT endpoint wiring', () => {
  it('does not trigger on partials/finals; onEndpoint fires one turn per utterance', async () => {
    const h = await makeServerSttHarness();

    await h.emit({ text: 'שלום', final: false });
    await h.emit({ text: 'שלום עולם', final: true });
    expect(h.controller.turnCount).toBe(0);

    await h.endpoint();
    expect(h.controller.turnCount).toBe(1);
    expect(h.brainTranscripts).toEqual(['שלום עולם']);

    // Second utterance: the SDK provider emits fresh text after the reset.
    await h.emit({ text: 'מה שלומך', final: true });
    expect(h.controller.turnCount).toBe(1);

    await h.endpoint();
    expect(h.controller.turnCount).toBe(2);
    expect(h.brainTranscripts[1]).toBe('מה שלומך');
  });

  it('fires a turn on the silence failsafe when no endpoint arrives', async () => {
    const h = await makeServerSttHarness(30);

    await h.emit({ text: 'מה', final: false });
    await h.emit({ text: 'מה שלומך', final: false });
    expect(h.controller.turnCount).toBe(0);

    await new Promise((resolve) => setTimeout(resolve, 90));
    expect(h.controller.turnCount).toBe(1);
    expect(h.brainTranscripts).toEqual(['מה שלומך']);
  });

  it('skips the silence failsafe for providers with reliable endpoint detection', async () => {
    // No explicit failsafe window; the provider declares endpointDetection, so the
    // timer must NOT be scheduled — only an explicit endpoint should fire a turn.
    const h = await makeServerSttHarness(0, { endpointDetection: true });

    await h.emit({ text: 'מה', final: false });
    await h.emit({ text: 'מה שלומך', final: false });

    await new Promise((resolve) => setTimeout(resolve, 90));
    expect(h.controller.turnCount).toBe(0);

    await h.endpoint();
    expect(h.controller.turnCount).toBe(1);
    expect(h.brainTranscripts).toEqual(['מה שלומך']);
  });

  it('re-enables the silence failsafe when an app sets a positive endpointSilenceMs', async () => {
    // Even a reliable-endpoint provider honors an explicit opt-in failsafe.
    const h = await makeServerSttHarness(30, { endpointDetection: true });

    await h.emit({ text: 'מה שלומך', final: false });
    await new Promise((resolve) => setTimeout(resolve, 90));
    expect(h.controller.turnCount).toBe(1);
  });

  it('defensively strips any leaked <end>/<fin> markers before the brain/chat', async () => {
    const h = await makeServerSttHarness();

    await h.emit({ text: 'שלום עולם<end>', final: true });
    await h.endpoint();

    expect(h.brainTranscripts).toEqual(['שלום עולם']);
    expect(h.sttFinals.join('|')).not.toContain('<end>');
  });

  it('defers the endpoint turn until the grace window elapses', async () => {
    const h = await makeServerSttHarness(0, { endpointDetection: true, endpointGraceMs: 50 });

    await h.emit({ text: 'מה שלומך', final: false });
    await h.endpoint();
    expect(h.controller.turnCount).toBe(0);

    await new Promise((resolve) => setTimeout(resolve, 80));
    expect(h.controller.turnCount).toBe(1);
    expect(h.brainTranscripts).toEqual(['מה שלומך']);
  });

  it('cancels a deferred endpoint turn when the user resumes speaking', async () => {
    const h = await makeServerSttHarness(0, { endpointDetection: true, endpointGraceMs: 50 });

    await h.emit({ text: 'מה', final: false });
    await h.endpoint();
    await h.emit({ text: 'more', final: false });

    await new Promise((resolve) => setTimeout(resolve, 80));
    expect(h.controller.turnCount).toBe(0);

    await h.endpoint();
    await new Promise((resolve) => setTimeout(resolve, 80));
    expect(h.controller.turnCount).toBe(1);
    expect(h.brainTranscripts).toEqual(['מה more']);
  });

  it('emits the stitched transcript to the client, not the bare resumed fragment', async () => {
    const h = await makeServerSttHarness(0, { endpointDetection: true, endpointGraceMs: 50 });

    await h.emit({ text: 'part one', final: true });
    await h.endpoint();
    // Resume within the grace window — the emitted final must carry the full
    // stitched text so the UI transcript mirror never hides pre-pause speech.
    await h.emit({ text: 'part two', final: true });
    expect(h.sttFinals).toEqual(['part one', 'part one part two']);

    await h.endpoint();
    await new Promise((resolve) => setTimeout(resolve, 80));
    expect(h.brainTranscripts).toEqual(['part one part two']);
  });
});
