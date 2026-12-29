import { createProviderRegistry, createTTSProvider } from '@plumbus/voice';
import { describe, expect, it, vi } from 'vitest';
import { DEEPDUB_TTS_REGISTRATION } from '../deepdub-tts.js';

interface CapturedCall {
  apiKey: string;
  opts: { protocol: string };
  text: string;
  params: Record<string, unknown>;
}

function makeFakeDeepdubFactory(captured: CapturedCall[], chunk = Buffer.from([10, 20, 30, 40])) {
  return (apiKey: string, opts: { protocol: 'websocket' }) => ({
    async connect() {
      return {};
    },
    async generateToBuffer(text: string, params: Record<string, unknown> = {}) {
      captured.push({ apiKey, opts, text, params });
      const onChunk = params.onChunk as ((c: Uint8Array) => void) | undefined;
      onChunk?.(chunk);
      return chunk;
    },
    disconnect() {},
  });
}

function createDeepdubProvider(
  deepdubClientFactory: unknown,
  voiceOptions: Record<string, unknown>,
  credentialOptions: Record<string, unknown> = {},
) {
  const registry = createProviderRegistry({
    tts: { deepdub: DEEPDUB_TTS_REGISTRATION },
  });
  return createTTSProvider({
    registry,
    providers: {
      providers: {
        deepdub: {
          apiKey: 'dd-key',
          // Reconnect spacing is zeroed by default so the retry tests do not
          // pay real seconds; the delay itself is asserted separately.
          options: { deepdubClientFactory, reconnectDelayMs: 0, ...credentialOptions },
        },
      },
    },
    voiceSlice: {
      provider: 'deepdub',
      model: 'dd-etts-3.2',
      voiceId: 'voice-he',
      locale: 'he-IL',
      options: voiceOptions,
    },
  });
}

describe('Deepdub TTS via @deepdub/node SDK', () => {
  it('uses the current model by default while preserving the chosen speaker', async () => {
    const captured: CapturedCall[] = [];
    const provider = createTTSProvider({
      registry: createProviderRegistry({ tts: { deepdub: DEEPDUB_TTS_REGISTRATION } }),
      providers: {
        providers: {
          deepdub: {
            apiKey: 'dd-test',
            options: { deepdubClientFactory: makeFakeDeepdubFactory(captured) },
          },
        },
      },
      voiceSlice: { provider: 'deepdub', voiceId: 'existing-speaker', locale: 'he-IL' },
    });
    for await (const _chunk of provider.synthesizeStream?.('שלום', undefined) ?? []) {
      /* drain */
    }
    expect(captured[0]?.params).toMatchObject({
      model: 'dd-etts-3.3',
      voicePromptId: 'existing-speaker',
    });
    expect(provider.usage?.()[0]?.model).toBe('deepdub-phantom-x');
  });

  it('synthesizes through the SDK with the proven Hebrew params and yields PCM chunks', async () => {
    const captured: CapturedCall[] = [];
    const provider = createDeepdubProvider(makeFakeDeepdubFactory(captured), {
      format: 'wav',
      sampleRate: 48000,
      targetGender: 'female',
      accentControl: { accentBaseLocale: 'he-IL', accentLocale: 'he-IL', accentRatio: 0.75 },
    });

    const chunks: Uint8Array[] = [];
    // No tone resolved (default delivery): params is undefined.
    for await (const chunk of provider.synthesizeStream('שלום', undefined)) {
      chunks.push(chunk);
    }

    expect(Buffer.concat(chunks.map((c) => Buffer.from(c)))).toEqual(Buffer.from([10, 20, 30, 40]));

    expect(captured).toHaveLength(1);
    const call = captured[0];
    expect(call?.apiKey).toBe('dd-key');
    expect(call?.opts).toEqual({ protocol: 'websocket' });
    expect(call?.text).toBe('שלום');
    expect(call?.params).toMatchObject({
      voicePromptId: 'voice-he',
      model: 'dd-etts-3.2',
      locale: 'he-IL',
      targetGender: 'female',
      accentControl: { accentBaseLocale: 'he-IL', accentLocale: 'he-IL', accentRatio: 0.75 },
      headerless: true,
    });
    // Default delivery: do NOT send shaping params, format, sampleRate, or realtime.
    expect(call?.params).not.toHaveProperty('tempo');
    expect(call?.params).not.toHaveProperty('variance');
    expect(call?.params).not.toHaveProperty('temperature');
    expect(call?.params).not.toHaveProperty('promptBoost');
    expect(call?.params).not.toHaveProperty('format');
    expect(call?.params).not.toHaveProperty('sampleRate');
    expect(call?.params).not.toHaveProperty('realtime');
  });

  it('meters usage as seconds of generated audio, not characters of input text', async () => {
    // Deepdub bills by minutes of generated audio. 48,000 samples/sec × 2
    // bytes/sample = 96,000 bytes per second of PCM16 mono.
    const secondOfAudio = Buffer.alloc(96_000);
    const provider = createDeepdubProvider(makeFakeDeepdubFactory([], secondOfAudio), {
      sampleRate: 48000,
    });

    for await (const _chunk of provider.synthesizeStream('שלום עולם', undefined)) {
      // consume
    }

    const records = provider.usage();
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({
      kind: 'synthesize',
      unit: 'seconds',
      quantity: 1,
    });
  });

  it('includes delivery shaping params only when a tone profile is active', async () => {
    const captured: CapturedCall[] = [];
    const provider = createDeepdubProvider(makeFakeDeepdubFactory(captured), {
      targetGender: 'female',
    });

    const tone = provider.mapDeliveryTone({
      pace: 'slow',
      warmth: 'high',
      energy: 'low',
      emotion: 'gentle',
    });
    for await (const _chunk of provider.synthesizeStream('שלום', tone)) {
      // consume
    }

    const call = captured[0];
    expect(call?.params).toMatchObject({
      voicePromptId: 'voice-he',
      model: 'dd-etts-3.2',
      tempo: 0.85,
      promptBoost: true,
      headerless: true,
      // Tone carried no gender → falls back to the static voice option.
      targetGender: 'female',
    });
  });

  it('lets a per-turn targetGender from the resolved tone override the static voice option', async () => {
    const captured: CapturedCall[] = [];
    const provider = createDeepdubProvider(makeFakeDeepdubFactory(captured), {
      targetGender: 'female',
    });

    const tone = provider.mapDeliveryTone({
      profile: 'warm_default',
      warmth: 'high',
      targetGender: 'male',
    });
    for await (const _chunk of provider.synthesizeStream('שלום', tone)) {
      // consume
    }

    const call = captured[0];
    expect(call?.params.targetGender).toBe('male');
  });

  it('a tone-supplied voiceId overrides the static voice prompt (style-variant switching)', async () => {
    const captured: CapturedCall[] = [];
    const provider = createDeepdubProvider(makeFakeDeepdubFactory(captured), {});

    const tone = provider.mapDeliveryTone({
      profile: 'apologetic_repair',
      pace: 'slow',
      voiceId: 'style-variant-apologetic',
    });
    for await (const _chunk of provider.synthesizeStream('סליחה, לא קלטתי', tone)) {
      // consume
    }

    expect(captured[0]?.params.voicePromptId).toBe('style-variant-apologetic');
  });

  it('without a tone voiceId the static voice prompt is used', async () => {
    const captured: CapturedCall[] = [];
    const provider = createDeepdubProvider(makeFakeDeepdubFactory(captured), {});

    const tone = provider.mapDeliveryTone({ profile: 'warm_default', warmth: 'high' });
    for await (const _chunk of provider.synthesizeStream('שלום', tone)) {
      // consume
    }

    expect(captured[0]?.params.voicePromptId).toBe('voice-he');
  });

  it('reconnects once when the Deepdub websocket drops before synthesis', async () => {
    const captured: CapturedCall[] = [];
    let connectCount = 0;
    let generateCount = 0;
    const provider = createDeepdubProvider(
      (apiKey: string, opts: { protocol: 'websocket' }) => ({
        async connect() {
          connectCount += 1;
          return {};
        },
        async generateToBuffer(text: string, params: Record<string, unknown> = {}) {
          generateCount += 1;
          if (generateCount === 1) {
            throw new Error('WebSocket is not connected. Call connect() first.');
          }
          captured.push({ apiKey, opts, text, params });
          const onChunk = params.onChunk as ((c: Uint8Array) => void) | undefined;
          onChunk?.(Buffer.from([1, 2, 3, 4]));
          return Buffer.from([1, 2, 3, 4]);
        },
        disconnect() {},
      }),
      { targetGender: 'female' },
    );

    const chunks: Uint8Array[] = [];
    for await (const chunk of provider.synthesizeStream('שלום', undefined)) {
      chunks.push(chunk);
    }

    expect(connectCount).toBe(2);
    expect(generateCount).toBe(2);
    expect(captured).toHaveLength(1);
    expect(chunks).toHaveLength(1);
  });

  it('keeps reconnecting up to three times and recovers on the last one', async () => {
    let connectCount = 0;
    let generateCount = 0;
    const provider = createDeepdubProvider(
      () => ({
        async connect() {
          connectCount += 1;
          return {};
        },
        async generateToBuffer(_text: string, params: Record<string, unknown> = {}) {
          generateCount += 1;
          // Initial attempt plus the first two retries all find a dead socket.
          if (generateCount <= 3) {
            throw new Error('WebSocket is not connected. Call connect() first.');
          }
          (params.onChunk as ((c: Uint8Array) => void) | undefined)?.(Buffer.from([9, 9]));
          return Buffer.from([9, 9]);
        },
        disconnect() {},
      }),
      { targetGender: 'female' },
    );

    const chunks: Uint8Array[] = [];
    for await (const chunk of provider.synthesizeStream('שלום', undefined)) {
      chunks.push(chunk);
    }

    expect(generateCount).toBe(4);
    expect(connectCount).toBe(4);
    expect(chunks).toHaveLength(1);
  });

  it('gives up after three reconnects and surfaces the last error', async () => {
    let generateCount = 0;
    const provider = createDeepdubProvider(
      () => ({
        async connect() {
          return {};
        },
        async generateToBuffer() {
          generateCount += 1;
          throw new Error('WebSocket is not connected. Call connect() first.');
        },
        disconnect() {},
      }),
      { targetGender: 'female' },
    );

    await expect(async () => {
      for await (const _chunk of provider.synthesizeStream('שלום', undefined)) {
        // drain
      }
    }).rejects.toThrow('WebSocket is not connected');
    // One initial attempt + RECONNECT_ATTEMPTS retries.
    expect(generateCount).toBe(4);
  });

  it('waits between reconnect attempts instead of hammering the socket', async () => {
    let generateCount = 0;
    const provider = createDeepdubProvider(
      () => ({
        async connect() {
          return {};
        },
        async generateToBuffer(_text: string, params: Record<string, unknown> = {}) {
          generateCount += 1;
          if (generateCount === 1) {
            throw new Error('WebSocket is not connected. Call connect() first.');
          }
          if (generateCount === 2) {
            throw new Error('WebSocket is not connected. Call connect() first.');
          }
          (params.onChunk as ((c: Uint8Array) => void) | undefined)?.(Buffer.from([1]));
          return Buffer.from([1]);
        },
        disconnect() {},
      }),
      { targetGender: 'female' },
      { reconnectDelayMs: 40 },
    );

    const startedAt = Date.now();
    for await (const _chunk of provider.synthesizeStream('שלום', undefined)) {
      // drain
    }
    // First retry is immediate; the second waits one delay.
    expect(Date.now() - startedAt).toBeGreaterThanOrEqual(35);
    expect(generateCount).toBe(3);
  });

  it('does not re-synthesize once audio has already been published', async () => {
    // Retrying after the listener has heard the opening would replay it.
    let generateCount = 0;
    const provider = createDeepdubProvider(
      () => ({
        async connect() {
          return {};
        },
        async generateToBuffer(_text: string, params: Record<string, unknown> = {}) {
          generateCount += 1;
          (params.onChunk as ((c: Uint8Array) => void) | undefined)?.(Buffer.from([7]));
          throw new Error('WebSocket is not connected. Call connect() first.');
        },
        disconnect() {},
      }),
      { targetGender: 'female' },
    );

    const chunks: Uint8Array[] = [];
    await expect(async () => {
      for await (const chunk of provider.synthesizeStream('שלום', undefined)) {
        chunks.push(chunk);
      }
    }).rejects.toThrow('WebSocket is not connected');
    expect(generateCount).toBe(1);
    expect(chunks).toHaveLength(1);
  });

  it('stops reconnecting when the turn is aborted', async () => {
    let generateCount = 0;
    const controller = new AbortController();
    const provider = createDeepdubProvider(
      () => ({
        async connect() {
          return {};
        },
        async generateToBuffer() {
          generateCount += 1;
          controller.abort();
          throw new Error('WebSocket is not connected. Call connect() first.');
        },
        disconnect() {},
      }),
      { targetGender: 'female' },
    );

    for await (const _chunk of provider.synthesizeStream('שלום', undefined, controller.signal)) {
      // drain
    }
    // An aborted turn stops consuming immediately, so the retry — if it ran at
    // all — would run detached. Give it a window to prove it does not.
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(generateCount).toBe(1);
  });

  it('recovers when the SDK throws the disconnect SYNCHRONOUSLY, as it really does', async () => {
    // @deepdub/node's generateToBuffer → generateTo are plain functions, and the
    // readyState check throws before any promise exists. With a non-async
    // #startGeneration the throw escaped past `.catch(retry)` and killed the
    // session — every fake in this file used `async generateToBuffer`, which
    // returns a rejection, so the retry looked healthy while production died.
    let connectCount = 0;
    let generateCount = 0;
    const provider = createDeepdubProvider(
      () => ({
        async connect() {
          connectCount += 1;
          return {};
        },
        // Deliberately NOT async — mirrors the SDK.
        generateToBuffer(_text: string, params: Record<string, unknown> = {}) {
          generateCount += 1;
          if (generateCount === 1) {
            throw new Error('WebSocket is not connected. Call connect() first.');
          }
          (params.onChunk as ((c: Uint8Array) => void) | undefined)?.(Buffer.from([3, 4]));
          return Promise.resolve(Buffer.from([3, 4]));
        },
        disconnect() {},
      }),
      { targetGender: 'female' },
    );

    const chunks: Uint8Array[] = [];
    for await (const chunk of provider.synthesizeStream('שלום', undefined)) {
      chunks.push(chunk);
    }

    expect(generateCount).toBe(2);
    expect(connectCount).toBe(2);
    expect(chunks).toHaveLength(1);
  });

  it('replaces a socket that has gone quiet instead of discovering it dead', async () => {
    // The far end closes idle connections and the SDK has no keepalive for this
    // socket, so a conversational pause is enough to lose it. Fake timers keep
    // the back-to-back leg deterministic — wall-clock CI can exceed a tiny
    // idleReconnectMs between two sequential awaits even with no sleep.
    vi.useFakeTimers();
    try {
      let connectCount = 0;
      const provider = createDeepdubProvider(
        () => ({
          async connect() {
            connectCount += 1;
            return {};
          },
          async generateToBuffer(_text: string, params: Record<string, unknown> = {}) {
            (params.onChunk as ((c: Uint8Array) => void) | undefined)?.(Buffer.from([1]));
            return Buffer.from([1]);
          },
          disconnect() {},
        }),
        { targetGender: 'female' },
        { idleReconnectMs: 20 },
      );

      for await (const _chunk of provider.synthesizeStream('שלום', undefined)) {
        // drain
      }
      expect(connectCount).toBe(1);

      // A back-to-back turn reuses the socket (no timer advance).
      for await (const _chunk of provider.synthesizeStream('שלום', undefined)) {
        // drain
      }
      expect(connectCount).toBe(1);

      // ...but one after a pause gets a fresh one.
      await vi.advanceTimersByTimeAsync(40);
      for await (const _chunk of provider.synthesizeStream('שלום', undefined)) {
        // drain
      }
      expect(connectCount).toBe(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('retries a refused initial connection before failing the turn', async () => {
    let connectCount = 0;
    const provider = createDeepdubProvider(
      () => ({
        async connect() {
          connectCount += 1;
          if (connectCount < 3) {
            throw new Error('connect ECONNREFUSED');
          }
          return {};
        },
        async generateToBuffer(_text: string, params: Record<string, unknown> = {}) {
          (params.onChunk as ((c: Uint8Array) => void) | undefined)?.(Buffer.from([5]));
          return Buffer.from([5]);
        },
        disconnect() {},
      }),
      { targetGender: 'female' },
    );

    const chunks: Uint8Array[] = [];
    for await (const chunk of provider.synthesizeStream('שלום', undefined)) {
      chunks.push(chunk);
    }

    expect(connectCount).toBe(3);
    expect(chunks).toHaveLength(1);
  });

  describe('cancelled replies', () => {
    /** An SDK client whose generation stays pending, as it does when nobody cancels it. */
    function makePendingFactory() {
      const state = {
        connects: 0,
        disconnects: 0,
        onChunk: undefined as ((c: Uint8Array) => void) | undefined,
      };
      const factory = () => ({
        async connect() {
          state.connects += 1;
          return {};
        },
        generateToBuffer(_text: string, params: Record<string, unknown> = {}) {
          state.onChunk = params.onChunk as (c: Uint8Array) => void;
          state.onChunk(new Uint8Array(4800));
          return new Promise(() => undefined);
        },
        disconnect() {
          state.disconnects += 1;
        },
      });
      return { state, factory };
    }

    it('drops late audio and closes the socket when the turn is interrupted', async () => {
      const { state, factory } = makePendingFactory();
      const provider = createDeepdubProvider(factory, { targetGender: 'female' });
      const controller = new AbortController();
      const heard: Uint8Array[] = [];
      for await (const chunk of provider.synthesizeStream('שלום', undefined, controller.signal)) {
        heard.push(chunk);
        controller.abort();
        // Audio the server still sends after the interruption.
        for (let i = 0; i < 100; i += 1) state.onChunk?.(new Uint8Array(65536));
      }
      expect(heard).toHaveLength(1);
      expect(state.disconnects).toBe(1);
      // Generated audio stays billed although it was never played.
      expect(provider.usage?.()[0]?.quantity).toBeCloseTo((4800 + 100 * 65536) / (2 * 48000));
    });

    it('abortAll retires the reply without a signal, and the next reply reconnects', async () => {
      const { state, factory } = makePendingFactory();
      const provider = createDeepdubProvider(factory, { targetGender: 'female' });
      const heard: Uint8Array[] = [];
      for await (const chunk of provider.synthesizeStream('שלום', undefined)) {
        heard.push(chunk);
        // Bounded: without a working abortAll this loop would read late audio forever.
        if (heard.length > 1) break;
        await provider.abortAll?.();
        state.onChunk?.(new Uint8Array(65536));
      }
      expect(heard).toHaveLength(1);
      expect(state.disconnects).toBe(1);

      for await (const chunk of provider.synthesizeStream('שוב', undefined)) {
        heard.push(chunk);
        break;
      }
      expect(state.connects).toBe(2);
      expect(heard).toHaveLength(2);
    });

    it('closes the socket when the consumer stops reading early', async () => {
      const { state, factory } = makePendingFactory();
      const provider = createDeepdubProvider(factory, { targetGender: 'female' });
      for await (const _chunk of provider.synthesizeStream('שלום', undefined)) {
        break;
      }
      expect(state.disconnects).toBe(1);
    });

    it('keeps the socket after a reply that finished normally', async () => {
      let disconnects = 0;
      const captured: CapturedCall[] = [];
      const base = makeFakeDeepdubFactory(captured);
      const provider = createDeepdubProvider(
        (apiKey: string, opts: { protocol: 'websocket' }) => ({
          ...base(apiKey, opts),
          disconnect() {
            disconnects += 1;
          },
        }),
        { targetGender: 'female' },
      );
      for await (const _chunk of provider.synthesizeStream('שלום', undefined)) {
        // drain
      }
      await provider.abortAll?.();
      expect(disconnects).toBe(0);
    });

    it('abortAll retires BOTH overlapping streams cleanly on barge-in', async () => {
      const state = {
        disconnects: 0,
        onChunks: [] as Array<(c: Uint8Array) => void>,
      };
      const factory = () => ({
        async connect() {
          return {};
        },
        generateToBuffer(_text: string, params: Record<string, unknown> = {}) {
          const onChunk = params.onChunk as (c: Uint8Array) => void;
          state.onChunks.push(onChunk);
          onChunk(new Uint8Array([state.onChunks.length, 1, 2, 3]));
          return new Promise(() => undefined);
        },
        disconnect() {
          state.disconnects += 1;
        },
      });

      const provider = createDeepdubProvider(factory, { targetGender: 'female' });
      const stream1 = provider.synthesizeStream('sentence one', undefined);
      const stream2 = provider.synthesizeStream('sentence two', undefined);

      // Pull the first chunk from each overlapping stream so both are active concurrently.
      const first1 = await stream1.next();
      const first2 = await stream2.next();
      expect(first1.done).toBe(false);
      expect(first2.done).toBe(false);
      expect(state.onChunks).toHaveLength(2);

      // Barge-in: abortAll must retire BOTH active streams, not only the most recent one.
      await provider.abortAll?.();
      for (const push of state.onChunks) {
        push(new Uint8Array(4096));
      }

      const [next1, next2] = await Promise.all([stream1.next(), stream2.next()]);
      expect(next1.done).toBe(true);
      expect(next2.done).toBe(true);
      expect(state.disconnects).toBe(1);
    });

    it('cancelling one overlapping stream via AbortSignal retires its sibling instead of hanging', async () => {
      const state = {
        disconnects: 0,
        onChunks: [] as Array<(c: Uint8Array) => void>,
      };
      const factory = () => ({
        async connect() {
          return {};
        },
        generateToBuffer(_text: string, params: Record<string, unknown> = {}) {
          const onChunk = params.onChunk as (c: Uint8Array) => void;
          state.onChunks.push(onChunk);
          onChunk(new Uint8Array([state.onChunks.length, 1, 2, 3]));
          return new Promise(() => undefined);
        },
        disconnect() {
          state.disconnects += 1;
        },
      });

      const provider = createDeepdubProvider(factory, { targetGender: 'female' });
      const controller1 = new AbortController();
      const stream1 = provider.synthesizeStream('sentence one', undefined, controller1.signal);
      const stream2 = provider.synthesizeStream('sentence two', undefined);

      expect((await stream1.next()).done).toBe(false);
      expect((await stream2.next()).done).toBe(false);

      // Start waiting on stream2 BEFORE stream1 aborts and disconnects the shared client.
      const pendingStream2Next = stream2.next();
      controller1.abort();

      const [next1, next2] = await Promise.all([stream1.next(), pendingStream2Next]);
      expect(next1.done).toBe(true);
      expect(next2.done).toBe(true);
      expect(state.disconnects).toBe(1);
    });

    it('early iterator return() on one overlapping stream disconnects once and wakes its sibling', async () => {
      const state = {
        disconnects: 0,
        onChunks: [] as Array<(c: Uint8Array) => void>,
      };
      const factory = () => ({
        async connect() {
          return {};
        },
        generateToBuffer(_text: string, params: Record<string, unknown> = {}) {
          const onChunk = params.onChunk as (c: Uint8Array) => void;
          state.onChunks.push(onChunk);
          onChunk(new Uint8Array([state.onChunks.length, 9, 9]));
          return new Promise(() => undefined);
        },
        disconnect() {
          state.disconnects += 1;
        },
      });

      const provider = createDeepdubProvider(factory, { targetGender: 'female' });
      const stream1 = provider.synthesizeStream('sentence one', undefined);
      const stream2 = provider.synthesizeStream('sentence two', undefined);

      expect((await stream1.next()).done).toBe(false);
      expect((await stream2.next()).done).toBe(false);

      const pendingStream2Next = stream2.next();
      const returned1 = await stream1.return(undefined);
      const next2 = await pendingStream2Next;

      expect(returned1.done).toBe(true);
      expect(next2.done).toBe(true);
      expect(state.disconnects).toBe(1);
    });

    it('abortAll discards remaining queued chunks on a settled-but-undrained stream without closing the socket', async () => {
      let disconnects = 0;
      const factory = () => ({
        async connect() {
          return {};
        },
        async generateToBuffer(_text: string, params: Record<string, unknown> = {}) {
          const onChunk = params.onChunk as (c: Uint8Array) => void;
          onChunk(new Uint8Array([1, 2]));
          onChunk(new Uint8Array([3, 4]));
          onChunk(new Uint8Array([5, 6]));
          return new Uint8Array(6);
        },
        disconnect() {
          disconnects += 1;
        },
      });

      const provider = createDeepdubProvider(factory, { targetGender: 'female' });
      const stream = provider.synthesizeStream('already settled', undefined);

      // Pull only the first chunk; generation has already settled with 2 more chunks buffered.
      const first = await stream.next();
      expect(first.done).toBe(false);
      expect(Array.from(first.value as Uint8Array)).toEqual([1, 2]);
      await Promise.resolve();

      await provider.abortAll?.();

      // Stale buffered chunks must be discarded, while the clean socket stays open for reuse.
      const afterAbort = await stream.next();
      expect(afterAbort.done).toBe(true);
      expect(disconnects).toBe(0);
    });

    it('handles overlapping disconnects cleanly and reconnects for the next turn', async () => {
      let connects = 0;
      let disconnects = 0;
      const factory = () => ({
        async connect() {
          connects += 1;
          return {};
        },
        generateToBuffer(_text: string, params: Record<string, unknown> = {}) {
          const onChunk = params.onChunk as (c: Uint8Array) => void;
          onChunk(new Uint8Array([connects, 7]));
          if (connects === 1) {
            return new Promise(() => undefined);
          }
          return Promise.resolve(new Uint8Array([connects, 7]));
        },
        disconnect() {
          disconnects += 1;
        },
      });

      const provider = createDeepdubProvider(factory, { targetGender: 'female' });
      const c1 = new AbortController();
      const c2 = new AbortController();
      const stream1 = provider.synthesizeStream('one', undefined, c1.signal);
      const stream2 = provider.synthesizeStream('two', undefined, c2.signal);

      expect((await stream1.next()).done).toBe(false);
      expect((await stream2.next()).done).toBe(false);

      // Overlapping cancellations + abortAll + flush must disconnect the shared client only once.
      c1.abort();
      c2.abort();
      await provider.abortAll?.();
      await provider.flush?.();

      const [r1, r2] = await Promise.all([stream1.next(), stream2.next()]);
      expect(r1.done).toBe(true);
      expect(r2.done).toBe(true);
      expect(disconnects).toBe(1);

      // Next turn opens a fresh socket and completes normally.
      const chunks: Uint8Array[] = [];
      for await (const chunk of provider.synthesizeStream('fresh turn', undefined)) {
        chunks.push(chunk);
      }
      expect(connects).toBe(2);
      expect(chunks).toHaveLength(1);
      expect(Array.from(chunks[0] ?? [])).toEqual([2, 7]);
    });

    it('drains a 5,000-chunk burst in exact FIFO order through the head-index queue', async () => {
      const BURST = 5_000;
      const factory = () => ({
        async connect() {
          return {};
        },
        async generateToBuffer(_text: string, params: Record<string, unknown> = {}) {
          const onChunk = params.onChunk as (c: Uint8Array) => void;
          for (let index = 0; index < BURST; index += 1) {
            onChunk(new Uint8Array([index & 0xff, (index >> 8) & 0xff]));
          }
          return new Uint8Array(0);
        },
        disconnect() {},
      });

      const provider = createDeepdubProvider(factory, { targetGender: 'female' });
      let received = 0;
      for await (const chunk of provider.synthesizeStream('burst test', undefined)) {
        expect(chunk[0]).toBe(received & 0xff);
        expect(chunk[1]).toBe((received >> 8) & 0xff);
        received += 1;
      }
      expect(received).toBe(BURST);
    });

    it('re-acquires cleanly across 3 overlapping streams so a stale client never disconnects a newer replacement client', async () => {
      interface FakeClientStats {
        id: number;
        connected: boolean;
        disconnects: number;
        generates: string[];
      }
      const clients: FakeClientStats[] = [];
      let releaseConnect1: (() => void) | undefined;
      let releaseStream3: (() => void) | undefined;
      let s3AllPromise: Promise<Uint8Array[]> | undefined;
      const controller1 = new AbortController();

      const factory = () => {
        const stats: FakeClientStats = {
          id: clients.length + 1,
          connected: false,
          disconnects: 0,
          generates: [],
        };
        clients.push(stats);
        return {
          async connect() {
            if (stats.id === 1) {
              await new Promise<void>((resolve) => {
                releaseConnect1 = resolve;
              });
            }
            stats.connected = true;
            return {};
          },
          generateToBuffer(text: string, params: Record<string, unknown> = {}) {
            stats.generates.push(text);
            if (!stats.connected) {
              throw new Error('WebSocket is not connected. Call connect() first.');
            }
            const onChunk = params.onChunk as (c: Uint8Array) => void;
            if (text === 'stream-1') {
              onChunk(new Uint8Array([stats.id, 1]));
              // Synchronously abort stream 1 and launch stream 3 BEFORE stream 2's
              // already-queued await continuation for client 1 runs.
              controller1.abort();
              const stream3 = provider.synthesizeStream('stream-3', undefined);
              s3AllPromise = (async () => {
                const out: Uint8Array[] = [];
                for await (const chunk of stream3) {
                  out.push(chunk);
                }
                return out;
              })();
              return new Promise(() => undefined);
            }
            if (text === 'stream-3') {
              onChunk(new Uint8Array([stats.id, 3]));
              return new Promise<Uint8Array>((resolve) => {
                releaseStream3 = () => {
                  onChunk(new Uint8Array([stats.id, 33]));
                  resolve(new Uint8Array([stats.id, 33]));
                };
              });
            }
            onChunk(new Uint8Array([stats.id, 2]));
            return Promise.resolve(new Uint8Array([stats.id, 2]));
          },
          disconnect() {
            stats.connected = false;
            stats.disconnects += 1;
          },
        };
      };

      const provider = createDeepdubProvider(factory, { targetGender: 'female' });

      // Stream 1 and Stream 2 both await the same initial connect (client 1).
      const stream1 = provider.synthesizeStream('stream-1', undefined, controller1.signal);
      const stream2 = provider.synthesizeStream('stream-2', undefined);

      const s1FirstPromise = stream1.next();
      const s2AllPromise = (async () => {
        const out: Uint8Array[] = [];
        for await (const chunk of stream2) {
          out.push(chunk);
        }
        return out;
      })();

      // Allow both streams to attach to client 1's connectPromise.
      await Promise.resolve();
      await Promise.resolve();
      expect(releaseConnect1).toBeDefined();

      releaseConnect1?.();

      const [s1First, s2Chunks] = await Promise.all([s1FirstPromise, s2AllPromise]);
      expect(s3AllPromise).toBeDefined();
      releaseStream3?.();
      const s3Chunks = await s3AllPromise;

      expect(s1First.done).toBe(true);
      // Stream 2 must NOT have generated on dead client 1 or disconnected client 2.
      expect(clients).toHaveLength(2);
      expect(clients[0]?.disconnects).toBe(1);
      expect(clients[0]?.generates).toEqual(['stream-1']);
      expect(clients[1]?.disconnects).toBe(0);
      expect(clients[1]?.generates).toContain('stream-2');
      expect(clients[1]?.generates).toContain('stream-3');
      // Both stream 2 and stream 3 succeeded cleanly on client 2 with no retry exhaustion.
      expect(s2Chunks.map((c) => Array.from(c))).toEqual([[2, 2]]);
      expect(s3Chunks?.map((c) => Array.from(c))).toEqual([
        [2, 3],
        [2, 33],
      ]);
    });

    it('stale retry backoff never disconnects a newer replacement client owned by another stream', async () => {
      interface FakeClientStats {
        id: number;
        disconnects: number;
        generates: string[];
      }
      const clients: FakeClientStats[] = [];
      let releaseStream3: (() => void) | undefined;
      let stream1EnteredBackoff: (() => void) | undefined;
      const stream1BackoffPromise = new Promise<void>((resolve) => {
        stream1EnteredBackoff = resolve;
      });

      const factory = () => {
        const stats: FakeClientStats = {
          id: clients.length + 1,
          disconnects: 0,
          generates: [],
        };
        clients.push(stats);
        return {
          async connect() {
            return {};
          },
          generateToBuffer(text: string, params: Record<string, unknown> = {}) {
            stats.generates.push(text);
            const onChunk = params.onChunk as (c: Uint8Array) => void;
            // Client 1 and client 2 fail stream-1 with disconnect; client 2 also hosts stream-2 which aborts.
            if (text === 'stream-1' && stats.id <= 2) {
              if (stats.id === 2) {
                stream1EnteredBackoff?.();
              }
              throw new Error('WebSocket is not connected. Call connect() first.');
            }
            if (text === 'stream-2') {
              onChunk(new Uint8Array([stats.id, 2]));
              return new Promise(() => undefined);
            }
            if (text === 'stream-3') {
              onChunk(new Uint8Array([stats.id, 3]));
              return new Promise<Uint8Array>((resolve) => {
                releaseStream3 = () => {
                  onChunk(new Uint8Array([stats.id, 33]));
                  resolve(new Uint8Array([stats.id, 33]));
                };
              });
            }
            onChunk(new Uint8Array([stats.id, 1]));
            return Promise.resolve(new Uint8Array([stats.id, 1]));
          },
          disconnect() {
            stats.disconnects += 1;
          },
        };
      };

      const provider = createDeepdubProvider(
        factory,
        { targetGender: 'female' },
        { reconnectDelayMs: 30 },
      );

      const s1Promise = (async () => {
        const out: Uint8Array[] = [];
        for await (const chunk of provider.synthesizeStream('stream-1', undefined)) {
          out.push(chunk);
        }
        return out;
      })();

      // Wait until stream-1 failed on client 2 and is sleeping before retry attempt 2.
      await stream1BackoffPromise;
      // Stream 2 attaches to client 2 and aborts, replacing client 2.
      const c2 = new AbortController();
      const stream2 = provider.synthesizeStream('stream-2', undefined, c2.signal);
      expect((await stream2.next()).done).toBe(false);
      c2.abort();
      expect((await stream2.next()).done).toBe(true);

      // Stream 3 connects healthy client 3 BEFORE stream-1 wakes from backoff.
      const stream3 = provider.synthesizeStream('stream-3', undefined);
      const s3First = await stream3.next();
      expect(s3First.done).toBe(false);
      expect(Array.from(s3First.value as Uint8Array)).toEqual([3, 3]);

      // Stream-1 wakes from backoff with stale failedClient = client 2:
      // #resetClient(client 2) must NOT disconnect healthy client 3!
      const s1Chunks = await s1Promise;
      releaseStream3?.();
      const s3Rest: Uint8Array[] = [];
      for await (const chunk of stream3) {
        s3Rest.push(chunk);
      }

      expect(clients).toHaveLength(3);
      expect(clients[0]?.disconnects).toBe(1);
      expect(clients[1]?.disconnects).toBe(1);
      expect(clients[2]?.disconnects).toBe(0);
      expect(s1Chunks.map((c) => Array.from(c))).toEqual([[3, 1]]);
      expect(s3Rest.map((c) => Array.from(c))).toEqual([[3, 33]]);
    });

    it('refreshes lastUsedAt on connect and does not discard an idle-aged socket while an unsettled stream is bound to it', async () => {
      vi.useFakeTimers();
      try {
        let connects = 0;
        let disconnects = 0;
        let releaseFirst: (() => void) | undefined;
        let failSecond = true;

        const factory = () => ({
          async connect() {
            connects += 1;
            return {};
          },
          generateToBuffer(text: string, params: Record<string, unknown> = {}) {
            const onChunk = params.onChunk as (c: Uint8Array) => void;
            if (text === 'long-running') {
              onChunk(new Uint8Array([1]));
              return new Promise<Uint8Array>((resolve) => {
                releaseFirst = () => {
                  onChunk(new Uint8Array([2]));
                  resolve(new Uint8Array([2]));
                };
              });
            }
            if (text === 'failing-turn' && failSecond) {
              failSecond = false;
              return Promise.reject(new Error('invalid voice prompt'));
            }
            onChunk(new Uint8Array([9]));
            return Promise.resolve(new Uint8Array([9]));
          },
          disconnect() {
            disconnects += 1;
          },
        });

        const provider = createDeepdubProvider(
          factory,
          { targetGender: 'female' },
          { idleReconnectMs: 20 },
        );

        // Start a long-running stream on client 1, then advance past idleReconnectMs.
        const longStream = provider.synthesizeStream('long-running', undefined);
        const firstChunk = await longStream.next();
        expect(firstChunk.done).toBe(false);
        expect(connects).toBe(1);

        await vi.advanceTimersByTimeAsync(40);

        // Starting another stream while longStream is still unsettled must NOT discard client 1.
        const overlapChunks: Uint8Array[] = [];
        for await (const chunk of provider.synthesizeStream('overlap', undefined)) {
          overlapChunks.push(chunk);
        }
        expect(overlapChunks).toHaveLength(1);
        expect(connects).toBe(1);
        expect(disconnects).toBe(0);

        // Finish longStream cleanly.
        releaseFirst?.();
        const secondChunk = await longStream.next();
        expect(secondChunk.done).toBe(false);
        expect((await longStream.next()).done).toBe(true);

        // Now go idle past idleReconnectMs with NO unsettled streams -> next turn reconnects.
        await vi.advanceTimersByTimeAsync(40);
        // Even if the new turn fails before #startGeneration finishes, connect() refreshed
        // #lastUsedAt so an immediate follow-up turn reuses client 2 instead of reconnecting again.
        await expect(async () => {
          for await (const _chunk of provider.synthesizeStream('failing-turn', undefined)) {
            // drain
          }
        }).rejects.toThrow('invalid voice prompt');
        expect(connects).toBe(2);
        expect(disconnects).toBe(1);

        for await (const _chunk of provider.synthesizeStream('after-failure', undefined)) {
          // drain
        }
        expect(connects).toBe(2);
        expect(disconnects).toBe(1);
      } finally {
        vi.useRealTimers();
      }
    });

    it('preserves retry eligibility when two overlapping streams hit a disconnected socket synchronously before emitting audio', async () => {
      interface FakeClientStats {
        id: number;
        disconnects: number;
        generates: string[];
      }
      const clients: FakeClientStats[] = [];
      let client1Dropped = false;

      const factory = () => {
        const stats: FakeClientStats = {
          id: clients.length + 1,
          disconnects: 0,
          generates: [],
        };
        clients.push(stats);
        return {
          async connect() {
            return {};
          },
          // Deliberately non-async to mirror @deepdub/node synchronous readyState throws.
          generateToBuffer(text: string, params: Record<string, unknown> = {}) {
            stats.generates.push(text);
            if (stats.id === 1 && client1Dropped) {
              throw new Error('WebSocket is not connected. Call connect() first.');
            }
            const chunk = new Uint8Array([stats.id, text.length]);
            (params.onChunk as ((c: Uint8Array) => void) | undefined)?.(chunk);
            return Promise.resolve(chunk);
          },
          disconnect() {
            stats.disconnects += 1;
          },
        };
      };

      const provider = createDeepdubProvider(factory, { targetGender: 'female' });

      // Warm up client 1 so both overlapping requests share a previously connected socket.
      const warmupChunks: Uint8Array[] = [];
      for await (const chunk of provider.synthesizeStream('warmup', undefined)) {
        warmupChunks.push(chunk);
      }
      expect(warmupChunks.map((c) => Array.from(c))).toEqual([[1, 6]]);
      expect(clients).toHaveLength(1);

      // Far end drops client 1 before two overlapping turns start.
      client1Dropped = true;

      const collect = async (text: string) => {
        const out: Uint8Array[] = [];
        for await (const chunk of provider.synthesizeStream(text, undefined)) {
          out.push(chunk);
        }
        return out;
      };

      const [chunksA, chunksB] = await Promise.all([collect('first'), collect('second!')]);

      expect(clients).toHaveLength(2);
      expect(clients[0]?.disconnects).toBe(1);
      expect(clients[0]?.generates).toEqual(['warmup', 'first', 'second!']);
      expect(clients[1]?.disconnects).toBe(0);
      expect(clients[1]?.generates).toEqual(expect.arrayContaining(['first', 'second!']));
      expect(chunksA.map((c) => Array.from(c))).toEqual([[2, 5]]);
      expect(chunksB.map((c) => Array.from(c))).toEqual([[2, 7]]);
    });

    it('preserves retry eligibility when two overlapping streams fail asynchronously on a previously connected socket before emitting audio', async () => {
      interface FakeClientStats {
        id: number;
        disconnects: number;
        generates: string[];
      }
      const clients: FakeClientStats[] = [];
      let client1Dropped = false;

      const factory = () => {
        const stats: FakeClientStats = {
          id: clients.length + 1,
          disconnects: 0,
          generates: [],
        };
        clients.push(stats);
        return {
          async connect() {
            return {};
          },
          async generateToBuffer(text: string, params: Record<string, unknown> = {}) {
            stats.generates.push(text);
            if (stats.id === 1 && client1Dropped) {
              // Stagger the second sibling slightly so the first has already reset client 1.
              if (text === 'second!') {
                await new Promise((resolve) => setTimeout(resolve, 10));
              }
              throw new Error('WebSocket is not connected. Call connect() first.');
            }
            const chunk = new Uint8Array([stats.id, text.length]);
            (params.onChunk as ((c: Uint8Array) => void) | undefined)?.(chunk);
            return chunk;
          },
          disconnect() {
            stats.disconnects += 1;
          },
        };
      };

      const provider = createDeepdubProvider(factory, { targetGender: 'female' });

      for await (const _chunk of provider.synthesizeStream('warmup', undefined)) {
        // drain
      }
      expect(clients).toHaveLength(1);

      client1Dropped = true;

      const collect = async (text: string) => {
        const out: Uint8Array[] = [];
        for await (const chunk of provider.synthesizeStream(text, undefined)) {
          out.push(chunk);
        }
        return out;
      };

      const [chunksA, chunksB] = await Promise.all([collect('first'), collect('second!')]);

      expect(clients).toHaveLength(2);
      expect(clients[0]?.disconnects).toBe(1);
      expect(clients[1]?.disconnects).toBe(0);
      expect(chunksA.map((c) => Array.from(c))).toEqual([[2, 5]]);
      expect(chunksB.map((c) => Array.from(c))).toEqual([[2, 7]]);
    });

    it('still retires a sibling that already yielded audio when another stream triggers a disconnect reset', async () => {
      let connects = 0;
      let disconnects = 0;

      const factory = () => {
        const id = ++connects;
        return {
          async connect() {
            return {};
          },
          generateToBuffer(text: string, params: Record<string, unknown> = {}) {
            const onChunk = params.onChunk as (c: Uint8Array) => void;
            if (id === 1 && text === 'already-playing') {
              onChunk(new Uint8Array([1, 9]));
              return new Promise(() => undefined);
            }
            if (id === 1 && text === 'late-turn') {
              throw new Error('WebSocket is not connected. Call connect() first.');
            }
            onChunk(new Uint8Array([id, 4]));
            return Promise.resolve(new Uint8Array([id, 4]));
          },
          disconnect() {
            disconnects += 1;
          },
        };
      };

      const provider = createDeepdubProvider(factory, { targetGender: 'female' });
      const playingStream = provider.synthesizeStream('already-playing', undefined);
      const firstChunk = await playingStream.next();
      expect(firstChunk.done).toBe(false);
      expect(Array.from(firstChunk.value as Uint8Array)).toEqual([1, 9]);

      const pendingPlayingNext = playingStream.next();

      const lateChunks: Uint8Array[] = [];
      for await (const chunk of provider.synthesizeStream('late-turn', undefined)) {
        lateChunks.push(chunk);
      }

      // Already-playing sibling terminates cleanly (no hang, no replay), while the zero-audio
      // stream recovers on a fresh socket.
      const afterDisconnect = await pendingPlayingNext;
      expect(afterDisconnect.done).toBe(true);
      expect(disconnects).toBe(1);
      expect(connects).toBe(2);
      expect(lateChunks.map((c) => Array.from(c))).toEqual([[2, 4]]);
    });

    it('flush() during a pending reconnect retires waiting streams and never opens a third socket or generates audio', async () => {
      interface FakeClientStats {
        id: number;
        disconnects: number;
        generates: string[];
      }
      const clients: FakeClientStats[] = [];
      let client1Dropped = false;
      let connect2Started!: () => void;
      const connect2StartedPromise = new Promise<void>((resolve) => {
        connect2Started = resolve;
      });
      let releaseConnect2: (() => void) | undefined;

      const factory = () => {
        const stats: FakeClientStats = {
          id: clients.length + 1,
          disconnects: 0,
          generates: [],
        };
        clients.push(stats);
        return {
          async connect() {
            if (stats.id === 2) {
              connect2Started();
              await new Promise<void>((resolve) => {
                releaseConnect2 = resolve;
              });
            }
            return {};
          },
          // Deliberately non-async to mirror @deepdub/node synchronous readyState throws.
          generateToBuffer(text: string, params: Record<string, unknown> = {}) {
            stats.generates.push(text);
            if (stats.id === 1 && client1Dropped) {
              throw new Error('WebSocket is not connected. Call connect() first.');
            }
            const chunk = new Uint8Array([stats.id, text.length]);
            (params.onChunk as ((c: Uint8Array) => void) | undefined)?.(chunk);
            return Promise.resolve(chunk);
          },
          disconnect() {
            stats.disconnects += 1;
          },
        };
      };

      const provider = createDeepdubProvider(factory, { targetGender: 'female' });

      // Warm up client 1 so both overlapping streams start on the shared socket.
      for await (const _chunk of provider.synthesizeStream('warmup', undefined)) {
        // drain
      }
      expect(clients).toHaveLength(1);

      // Client 1 drops before two overlapping streams start; both enter reconnect on client 2.
      client1Dropped = true;

      const collect = async (text: string) => {
        const out: Uint8Array[] = [];
        for await (const chunk of provider.synthesizeStream(text, undefined)) {
          out.push(chunk);
        }
        return out;
      };

      const streamAPromise = collect('first');
      const streamBPromise = collect('second!');

      // Wait until reconnect has opened client 2 and is awaiting its connect().
      await connect2StartedPromise;
      expect(clients).toHaveLength(2);

      // Teardown while client 2 is still connecting: must retire both waiting streams
      // and invalidate client 2 so neither stream opens client 3 or synthesizes audio.
      await provider.flush?.();

      const [chunksA, chunksB] = await Promise.all([streamAPromise, streamBPromise]);
      expect(chunksA).toEqual([]);
      expect(chunksB).toEqual([]);

      // Let stale client 2 finish connecting and verify no detached retry opens client 3.
      releaseConnect2?.();
      await new Promise((resolve) => setTimeout(resolve, 20));

      expect(clients).toHaveLength(2);
      expect(clients[0]?.disconnects).toBe(1);
      expect(clients[1]?.disconnects).toBe(1);
      expect(clients[1]?.generates).toEqual([]);

      // A brand new turn started AFTER flush() still works cleanly on client 3.
      const freshChunks = await collect('after-flush');
      expect(clients).toHaveLength(3);
      expect(freshChunks.map((c) => Array.from(c))).toEqual([[3, 11]]);
    });

    it('flush() during an initial pending connect retires the waiting stream without opening a replacement socket', async () => {
      interface FakeClientStats {
        id: number;
        disconnects: number;
        generates: string[];
      }
      const clients: FakeClientStats[] = [];
      let connect1Started!: () => void;
      const connect1StartedPromise = new Promise<void>((resolve) => {
        connect1Started = resolve;
      });
      let releaseConnect1: (() => void) | undefined;

      const factory = () => {
        const stats: FakeClientStats = {
          id: clients.length + 1,
          disconnects: 0,
          generates: [],
        };
        clients.push(stats);
        return {
          async connect() {
            if (stats.id === 1) {
              connect1Started();
              await new Promise<void>((resolve) => {
                releaseConnect1 = resolve;
              });
            }
            return {};
          },
          generateToBuffer(text: string, params: Record<string, unknown> = {}) {
            stats.generates.push(text);
            const chunk = new Uint8Array([stats.id, text.length]);
            (params.onChunk as ((c: Uint8Array) => void) | undefined)?.(chunk);
            return Promise.resolve(chunk);
          },
          disconnect() {
            stats.disconnects += 1;
          },
        };
      };

      const provider = createDeepdubProvider(factory, { targetGender: 'female' });
      const streamPromise = (async () => {
        const out: Uint8Array[] = [];
        for await (const chunk of provider.synthesizeStream('pending-initial', undefined)) {
          out.push(chunk);
        }
        return out;
      })();

      await connect1StartedPromise;
      await provider.flush?.();

      const chunks = await streamPromise;
      expect(chunks).toEqual([]);

      releaseConnect1?.();
      await new Promise((resolve) => setTimeout(resolve, 20));

      expect(clients).toHaveLength(1);
      expect(clients[0]?.disconnects).toBe(1);
      expect(clients[0]?.generates).toEqual([]);
    });
  });
});
