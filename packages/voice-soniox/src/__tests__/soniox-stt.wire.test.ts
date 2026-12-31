import { createProviderRegistry, createSTTProvider } from '@plumbus/voice';
import { describe, expect, it, vi } from 'vitest';
import { SONIOX_STT_REGISTRATION } from '../soniox-stt.js';

type Handler = (...args: unknown[]) => void;

class FakeSonioxSession {
  readonly handlers: Record<string, Handler[]> = {};
  readonly audioChunks: Uint8Array[] = [];
  connected = false;
  finalizeCount = 0;
  closed = false;

  on(event: string, handler: Handler): this {
    const list = this.handlers[event] ?? [];
    list.push(handler);
    this.handlers[event] = list;
    return this;
  }
  emit(event: string, ...args: unknown[]): void {
    for (const handler of this.handlers[event] ?? []) {
      handler(...args);
    }
  }
  async connect(): Promise<void> {
    this.connected = true;
  }
  sendAudio(data: Uint8Array): void {
    this.audioChunks.push(data);
  }
  finalize(): void {
    this.finalizeCount += 1;
  }
  async finish(): Promise<void> {}
  close(): void {
    this.closed = true;
  }
}

function makeFactory(session: FakeSonioxSession, captured: { config?: Record<string, unknown> }) {
  return () => ({
    realtime: {
      stt(config: Record<string, unknown>) {
        captured.config = config;
        return session;
      },
    },
  });
}

function createSonioxProvider(
  session: FakeSonioxSession,
  captured: { config?: Record<string, unknown> },
  extraOptions: Record<string, unknown> = {},
  languages: string[] = ['he', 'en'],
) {
  const registry = createProviderRegistry({
    stt: { soniox: SONIOX_STT_REGISTRATION },
  });
  return createSTTProvider({
    registry,
    providers: {
      providers: {
        soniox: {
          apiKey: 'soniox-key',
          options: { sonioxClientFactory: makeFactory(session, captured) },
        },
      },
    },
    voiceSlice: {
      provider: 'soniox',
      model: 'stt-rt-v5',
      languages,
      options: {
        enableEndpointDetection: true,
        maxEndpointDelayMs: 3000,
        contextTerms: ['AcmeApp'],
        ...extraOptions,
      },
    },
  });
}

describe('Soniox STT via @soniox/node SDK', () => {
  it('forwards server-resolved general context and verified terms without replacing transcript text', async () => {
    const session = new FakeSonioxSession();
    const captured: { config?: Record<string, unknown> } = {};
    const provider = createSonioxProvider(session, captured);
    const context = {
      general: [{ key: 'subject', value: 'נועה' }],
      terms: ['קריית אונו'],
      text: 'A memoir interview',
    };
    const transcripts: string[] = [];
    await provider.connect({
      sessionId: 'context',
      context,
      onTranscript: (event) => {
        transcripts.push(event.text);
      },
    });
    await provider.sendAudio?.({ chunk: new Uint8Array(640) });
    expect(captured.config?.context).toEqual(context);
    session.emit('result', { tokens: [{ text: 'מה שהמערכת שמעה', is_final: true }] });
    expect(transcripts.at(-1)).toBe('מה שהמערכת שמעה');
    await provider.disconnect?.();
  });

  it('reports SDK failure to the controller and can retry after an initial connection failure', async () => {
    const session = new FakeSonioxSession();
    let attempts = 0;
    session.connect = async () => {
      attempts += 1;
      if (attempts === 1) throw new Error('temporary failure');
      session.connected = true;
    };
    const provider = createSonioxProvider(session, {});
    const errors: string[] = [];
    await provider.connect({
      sessionId: 'retry',
      onError(error) {
        errors.push(error.message);
      },
    });
    await expect(provider.sendAudio?.({ chunk: new Uint8Array(640) })).rejects.toThrow(
      'temporary failure',
    );
    await provider.sendAudio?.({ chunk: new Uint8Array(640) });
    session.emit('error', new Error('provider stopped'));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(attempts).toBe(2);
    expect(errors).toEqual(['temporary failure', 'provider stopped']);
    await provider.disconnect?.();
  });

  it('opens a real-time session with the configured options and streams audio', async () => {
    const session = new FakeSonioxSession();
    const captured: { config?: Record<string, unknown> } = {};
    const provider = createSonioxProvider(session, captured);

    await provider.connect?.({ sessionId: 'soniox-1' });
    await provider.sendAudio?.({
      chunk: Uint8Array.from([1, 2, 3, 4]),
      contentType: 'pcm16;rate=16000;channels=1',
    });

    expect(session.connected).toBe(true);
    expect(session.audioChunks).toHaveLength(1);
    expect(captured.config).toMatchObject({
      model: 'stt-rt-v5',
      audio_format: 'pcm_s16le',
      sample_rate: 16000,
      num_channels: 1,
      language_hints: ['he', 'en'],
      enable_endpoint_detection: true,
      max_endpoint_delay_ms: 3000,
      context: { terms: ['AcmeApp'] },
    });
  });

  it('sends language_hints_strict when a single language is hinted (vendor accuracy default)', async () => {
    const session = new FakeSonioxSession();
    const captured: { config?: Record<string, unknown> } = {};
    const provider = createSonioxProvider(session, captured, {}, ['he']);

    await provider.connect?.({ sessionId: 'soniox-strict' });
    await provider.sendAudio?.({
      chunk: Uint8Array.from([1, 2, 3, 4]),
      contentType: 'pcm16;rate=16000;channels=1',
    });

    expect(captured.config?.language_hints).toEqual(['he']);
    expect(captured.config?.language_hints_strict).toBe(true);
  });

  it('omits language_hints_strict for multi-language hints unless explicitly enabled', async () => {
    const session = new FakeSonioxSession();
    const capturedDefault: { config?: Record<string, unknown> } = {};
    const multi = createSonioxProvider(session, capturedDefault);
    await multi.connect?.({ sessionId: 'soniox-multi' });
    await multi.sendAudio?.({
      chunk: Uint8Array.from([1, 2, 3, 4]),
      contentType: 'pcm16;rate=16000;channels=1',
    });
    expect(capturedDefault.config?.language_hints_strict).toBeUndefined();

    const sessionStrict = new FakeSonioxSession();
    const capturedStrict: { config?: Record<string, unknown> } = {};
    const forced = createSonioxProvider(sessionStrict, capturedStrict, {
      languageHintsStrict: true,
    });
    await forced.connect?.({ sessionId: 'soniox-multi-strict' });
    await forced.sendAudio?.({
      chunk: Uint8Array.from([1, 2, 3, 4]),
      contentType: 'pcm16;rate=16000;channels=1',
    });
    expect(capturedStrict.config?.language_hints_strict).toBe(true);
  });

  it('an explicit languageHintsStrict: false overrides the single-language default', async () => {
    const session = new FakeSonioxSession();
    const captured: { config?: Record<string, unknown> } = {};
    const provider = createSonioxProvider(session, captured, { languageHintsStrict: false }, [
      'he',
    ]);

    await provider.connect?.({ sessionId: 'soniox-strict-off' });
    await provider.sendAudio?.({
      chunk: Uint8Array.from([1, 2, 3, 4]),
      contentType: 'pcm16;rate=16000;channels=1',
    });

    expect(captured.config?.language_hints_strict).toBeUndefined();
  });

  it('maps endpointSensitivity to endpoint_sensitivity in the Soniox config', async () => {
    const session = new FakeSonioxSession();
    const captured: { config?: Record<string, unknown> } = {};
    const provider = createSonioxProvider(session, captured, { endpointSensitivity: -0.3 });

    await provider.connect?.({ sessionId: 'soniox-sensitivity' });
    await provider.sendAudio?.({
      chunk: Uint8Array.from([1, 2, 3, 4]),
      contentType: 'pcm16;rate=16000;channels=1',
    });

    expect(captured.config?.endpoint_sensitivity).toBe(-0.3);
  });

  it('emits clean partial transcripts and fires onEndpoint with the final utterance', async () => {
    const session = new FakeSonioxSession();
    const captured: { config?: Record<string, unknown> } = {};
    const provider = createSonioxProvider(session, captured);

    const transcripts: STTLike[] = [];
    let endpoints = 0;
    await provider.connect?.({
      sessionId: 'soniox-2',
      onTranscript: (event) => {
        transcripts.push({ text: event.text, final: event.final });
      },
      onEndpoint: () => {
        endpoints += 1;
      },
    });
    await provider.sendAudio?.({
      chunk: Uint8Array.from([1, 2, 3, 4]),
      contentType: 'pcm16;rate=16000;channels=1',
    });

    // Soniox finalizes word-by-word; the SDK fires `endpoint` at end-of-speech.
    session.emit('result', {
      tokens: [{ text: 'שלום', is_final: true, confidence: 0.95, language: 'he' }],
    });
    session.emit('result', {
      tokens: [{ text: ' עולם', is_final: true, confidence: 0.92, language: 'he' }],
    });
    session.emit('endpoint');
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(endpoints).toBe(1);
    const final = transcripts.find((t) => t.final);
    expect(final?.text).toBe('שלום עולם');
    expect(transcripts.every((t) => !t.text.includes('<end>'))).toBe(true);
  });

  it('fires onEndpoint from the in-stream <end> token without the endpoint event', async () => {
    const session = new FakeSonioxSession();
    const captured: { config?: Record<string, unknown> } = {};
    const provider = createSonioxProvider(session, captured);

    const transcripts: STTLike[] = [];
    let endpoints = 0;
    await provider.connect?.({
      sessionId: 'soniox-end-token',
      onTranscript: (event) => {
        transcripts.push({ text: event.text, final: event.final });
      },
      onEndpoint: () => {
        endpoints += 1;
      },
    });
    await provider.sendAudio?.({
      chunk: Uint8Array.from([1, 2, 3, 4]),
      contentType: 'pcm16;rate=16000;channels=1',
    });

    // Soniox delivers the endpoint as a control token in the result stream.
    session.emit('result', {
      tokens: [
        { text: 'שלום', is_final: true, confidence: 0.95, language: 'he' },
        { text: '<end>', is_final: true },
      ],
    });
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(endpoints).toBe(1);
    const final = transcripts.find((t) => t.final);
    expect(final?.text).toBe('שלום');
    expect(transcripts.every((t) => !t.text.includes('<end>'))).toBe(true);
  });

  it('does not double-fire onEndpoint when both the <end> token and endpoint event arrive', async () => {
    const session = new FakeSonioxSession();
    const captured: { config?: Record<string, unknown> } = {};
    const provider = createSonioxProvider(session, captured);

    let endpoints = 0;
    await provider.connect?.({
      sessionId: 'soniox-end-dup',
      onTranscript: () => {},
      onEndpoint: () => {
        endpoints += 1;
      },
    });
    await provider.sendAudio?.({
      chunk: Uint8Array.from([1, 2, 3, 4]),
      contentType: 'pcm16;rate=16000;channels=1',
    });

    session.emit('result', {
      tokens: [
        { text: 'hi', is_final: true },
        { text: '<end>', is_final: true },
      ],
    });
    session.emit('endpoint');
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(endpoints).toBe(1);
  });

  it('resets utterance state between endpoints (second utterance is independent)', async () => {
    const session = new FakeSonioxSession();
    const captured: { config?: Record<string, unknown> } = {};
    const provider = createSonioxProvider(session, captured);

    const finals: string[] = [];
    await provider.connect?.({
      sessionId: 'soniox-3',
      onTranscript: (event) => {
        if (event.final) finals.push(event.text);
      },
      onEndpoint: () => {},
    });
    await provider.sendAudio?.({
      chunk: Uint8Array.from([1, 2, 3, 4]),
      contentType: 'pcm16;rate=16000;channels=1',
    });

    session.emit('result', { tokens: [{ text: 'first', is_final: true }] });
    session.emit('endpoint');
    session.emit('result', { tokens: [{ text: 'second', is_final: true }] });
    session.emit('endpoint');
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(finals).toContain('first');
    expect(finals).toContain('second');
    expect(finals.some((t) => t.includes('firstsecond'))).toBe(false);
  });

  it('preserves Hebrew inter-word spacing across streamed final and pending tokens', async () => {
    const session = new FakeSonioxSession();
    const captured: { config?: Record<string, unknown> } = {};
    const provider = createSonioxProvider(session, captured);

    const transcripts: string[] = [];
    let endpointText = '';
    await provider.connect?.({
      sessionId: 'soniox-he-spacing',
      onTranscript: (event) => {
        transcripts.push(event.text);
      },
      onEndpoint: () => {
        endpointText = transcripts.at(-1) ?? '';
      },
    });
    await provider.sendAudio?.({
      chunk: Uint8Array.from([1, 2, 3, 4]),
      contentType: 'pcm16;rate=16000;channels=1',
    });

    // Soniox streams Hebrew with leading spaces on word tokens.
    session.emit('result', {
      tokens: [{ text: 'את', is_final: true, language: 'he' }],
    });
    session.emit('result', {
      tokens: [{ text: ' המעבר', is_final: true, language: 'he' }],
    });
    session.emit('result', {
      tokens: [{ text: ' עצמו', is_final: true, language: 'he' }],
    });
    session.emit('result', {
      tokens: [
        { text: ' אני', is_final: true, language: 'he' },
        { text: ' לא', is_final: false, language: 'he' },
      ],
    });
    session.emit('result', {
      tokens: [
        { text: ' לא', is_final: true, language: 'he' },
        { text: ' זוכר', is_final: false, language: 'he' },
      ],
    });
    session.emit('result', {
      tokens: [
        { text: ' זוכר', is_final: true, language: 'he' },
        { text: ' בשלמותו', is_final: true, language: 'he' },
        { text: '<end>', is_final: true },
      ],
    });
    await new Promise((resolve) => setTimeout(resolve, 0));

    const expected = 'את המעבר עצמו אני לא זוכר בשלמותו';
    expect(transcripts.at(-1)).toBe(expected);
    expect(endpointText).toBe(expected);
    expect(transcripts.every((t) => !t.includes('<end>'))).toBe(true);
  });

  it('closes an orphaned Soniox session when disconnect() runs while connect() is in flight', async () => {
    const session = new FakeSonioxSession();
    const closeSpy = vi.spyOn(session, 'close');
    let resolveConnect!: () => void;
    session.connect = () =>
      new Promise<void>((resolve) => {
        resolveConnect = resolve;
      });
    const provider = createSonioxProvider(session, {});
    await provider.connect({ sessionId: 'race' });

    const sendPromise = provider.sendAudio?.({ chunk: new Uint8Array(640) });
    await new Promise((r) => setTimeout(r, 5));
    await provider.disconnect?.();
    resolveConnect();

    await expect(sendPromise).rejects.toThrow(/disconnected during connect/i);
    expect(closeSpy).toHaveBeenCalledTimes(1);
  });
});

interface STTLike {
  text: string;
  final: boolean;
}
