import type { TtsParams } from '@deepdub/node';
import { ErrorCode, PlumbusError } from '@plumbus/core/errors';
import {
  type DeliveryTone,
  getVoiceModelOption,
  normalizeVoiceList,
  type TTSProvider,
  type TTSProviderRegistration,
  type VoiceProviderCredentials,
  type VoiceTtsConfig,
} from '@plumbus/voice/provider-kit';
import {
  type DeepdubClientFactory,
  type DeepdubSdkClient,
  resolveDeepdubClientFactory,
  resolveDeepdubRestBaseUrl,
} from './deepdub-client.js';
import {
  DEEPDUB_CLONE_CAPABILITIES,
  DeepdubVoiceCloneProvider,
  deepdubSynthesizeWithVoiceReference,
} from './deepdub-voice-clone.js';
import { DEEPDUB_TTS_DESCRIPTOR, DEEPDUB_TTS_MODELS } from './descriptor.js';
import { DEEPDUB_VOICE_PRICING } from './pricing.js';

/**
 * Deepdub keeps one long-lived websocket per provider instance, and an idle
 * conversational gap is enough for the far end to close it — the next reply
 * then fails with "WebSocket is not connected", which reads to the user as the
 * voice dying mid-session. Reconnect attempts after a drop, spaced so a
 * momentary refusal is not mistaken for a dead service.
 */
const RECONNECT_ATTEMPTS = 3;
const RECONNECT_DELAY_MS = 1000;
const MAX_CLIENT_SWAP_RETRIES = RECONNECT_ATTEMPTS * 4;
/** Internal signal that an in-flight connect() raced with #resetClient(). */
class DeepdubClientResetError extends PlumbusError {
  constructor() {
    super(ErrorCode.Conflict, 'Deepdub TTS client reset during connect');
  }
}
/**
 * Reconnect before synthesizing when the socket has been quiet this long. The
 * far end (`wss://wsapi.deepdub.ai/open`) closes idle connections and the SDK
 * has no keepalive for this socket — it ships `asyncStreamPing` only for its
 * separate streaming endpoint, and API Gateway ignores websocket ping frames
 * anyway, so a heartbeat would have to be an application message on a route
 * this API does not document. Reconnecting on demand needs no such guess: a
 * handshake costs milliseconds next to synthesis, and only after a real pause.
 */
const IDLE_RECONNECT_MS = 120_000;

class DeepdubTTSProvider implements TTSProvider {
  readonly capabilities = DEEPDUB_TTS_DESCRIPTOR;
  // Deepdub bills by minutes of generated audio, so usage is metered in
  // output bytes and converted to seconds at the stream's sample rate.
  #audioBytes = 0;
  readonly usageIsCumulative = true;
  #client: DeepdubSdkClient | undefined;
  #connectPromise: Promise<DeepdubSdkClient> | undefined;
  #lastUsedAt = 0;
  /** Cancels any replies currently being synthesized (including overlapping streams). */
  readonly #activeStreams = new Set<{
    retire: () => void;
    onClientDisconnect: () => void;
    getClient: () => DeepdubSdkClient | undefined;
    isSettled: () => boolean;
  }>();
  readonly #reconnectDelayMs: number;
  readonly #idleReconnectMs: number;

  constructor(
    private readonly credentials: VoiceProviderCredentials,
    private readonly voiceSlice: VoiceTtsConfig,
  ) {
    this.#reconnectDelayMs = resolveReconnectDelayMs(credentials);
    this.#idleReconnectMs = resolveIdleReconnectMs(credentials);
  }

  /** Drop a socket that has been idle long enough for the far end to close it. */
  #discardIfStale(): void {
    const client = this.#client;
    if (!client || this.#lastUsedAt === 0) {
      return;
    }
    if (Date.now() - this.#lastUsedAt < this.#idleReconnectMs) {
      return;
    }
    // Never discard a socket that still has unsettled streams generating on it.
    for (const stream of this.#activeStreams) {
      if (stream.getClient() === client && !stream.isSettled()) {
        return;
      }
    }
    console.info('[voice-tts] deepdub socket idle — reconnecting before synthesis', {
      idleMs: Date.now() - this.#lastUsedAt,
    });
    this.#resetClient(client);
  }

  /**
   * Opens the websocket, retrying a refused connection on the same schedule as
   * a dropped one. Surfaces the last error when every attempt fails.
   */
  async #connectWithRetry(signal?: AbortSignal): Promise<DeepdubSdkClient | undefined> {
    let lastError: unknown;
    let attempt = 1;
    let resetSwaps = 0;
    while (attempt <= RECONNECT_ATTEMPTS) {
      if (signal?.aborted) {
        return undefined;
      }
      try {
        const client = await raceWithAbort(this.#getClient(), signal);
        if (!client || signal?.aborted) {
          return undefined;
        }
        return client;
      } catch (error: unknown) {
        if (signal?.aborted) {
          return undefined;
        }
        if (error instanceof DeepdubClientResetError) {
          resetSwaps += 1;
          if (resetSwaps <= MAX_CLIENT_SWAP_RETRIES) {
            continue;
          }
        }
        lastError = error;
        console.warn('[voice-tts] deepdub connect failed', {
          attempt,
          of: RECONNECT_ATTEMPTS,
          message: error instanceof Error ? error.message : String(error),
        });
        attempt += 1;
        if (attempt <= RECONNECT_ATTEMPTS) {
          await sleep(this.#reconnectDelayMs, signal);
          if (signal?.aborted) {
            return undefined;
          }
        }
      }
    }
    throw lastError instanceof Error ? lastError : new Error(String(lastError));
  }

  mapDeliveryTone(tone: DeliveryTone) {
    return {
      // Per-turn style-variant switching: a tone-supplied voiceId (a
      // voicePromptId of the same speaker family) overrides the static voice.
      voiceId: tone.voiceId ?? this.voiceSlice.voiceId,
      model: this.voiceSlice.model ?? DEEPDUB_TTS_MODELS[0]?.id,
      tempo: mapPace(tone.pace),
      variance: mapWarmth(tone.warmth),
      temperature: mapEnergy(tone.energy),
      promptBoost: Boolean(tone.emotion && tone.emotion !== 'neutral'),
      locale: this.voiceSlice.locale,
      targetGender: tone.targetGender,
    };
  }

  async *synthesizeStream(text: string, params: unknown, signal?: AbortSignal) {
    const voiceReference = resolveVoiceReference(this.voiceSlice.options, params);
    if (voiceReference) {
      const buffer = await deepdubSynthesizeWithVoiceReference(this.credentials, {
        text,
        audio: voiceReference,
        locale: this.voiceSlice.locale,
        model: this.voiceSlice.model,
      });
      if (signal?.aborted) {
        return;
      }
      this.#audioBytes += buffer.byteLength;
      yield buffer;
      return;
    }

    if (signal?.aborted) {
      return;
    }

    const options = this.#buildGenerationParams(params);

    const queue: Array<Uint8Array | undefined> = [];
    let queueHead = 0;
    let wake: (() => void) | undefined;
    let finished = false;
    let failure: Error | undefined;
    let firstChunkLogged = false;
    let generationSettled = false;
    let retired = false;
    let activeClient: DeepdubSdkClient | undefined;
    let onClientDisconnect: (() => void) | undefined;
    const streamAbort = new AbortController();
    const cancelSignal = streamAbort.signal;

    // A cancelled reply (barge-in, abortAll, flush, or the consumer leaving early)
    // drops its queued audio and closes its socket if generation is still in flight.
    // The SDK keeps buffering a whole reply until the server finishes it and has
    // no cancel call, so closing the socket is what stops late audio piling up;
    // the next reply reconnects.
    const streamEntry = {
      retire: () => retire(),
      onClientDisconnect: () => {
        if (firstChunkLogged) {
          retire();
        } else {
          onClientDisconnect?.();
        }
      },
      getClient: () => activeClient,
      isSettled: () => generationSettled,
    };
    const retire = () => {
      if (retired) return;
      retired = true;
      finished = true;
      onClientDisconnect = undefined;
      queue.length = 0;
      queueHead = 0;
      signal?.removeEventListener('abort', retire);
      this.#activeStreams.delete(streamEntry);
      streamAbort.abort();
      wake?.();
      if (!generationSettled && activeClient) {
        this.#resetClient(activeClient, 'abort');
      }
    };
    signal?.addEventListener('abort', retire, { once: true });
    this.#activeStreams.add(streamEntry);

    const pushChunk = (chunk: Uint8Array) => {
      if (!chunk || chunk.length === 0) return;
      // Generated audio is billed even when nobody hears it.
      this.#audioBytes += chunk.byteLength;
      if (retired) return;
      if (!firstChunkLogged) {
        firstChunkLogged = true;
        console.info('[voice-tts] first deepdub audio chunk received', {
          bytes: chunk.byteLength,
        });
      }
      queue.push(chunk);
      wake?.();
    };

    let client: DeepdubSdkClient | undefined;
    try {
      let acquireSwaps = 0;
      while (!retired && !cancelSignal.aborted) {
        this.#discardIfStale();
        const candidate = await this.#connectWithRetry(cancelSignal);
        if (!candidate || retired || cancelSignal.aborted) {
          break;
        }
        if (this.#client === candidate) {
          client = candidate;
          activeClient = client;
          break;
        }
        acquireSwaps += 1;
        if (acquireSwaps > MAX_CLIENT_SWAP_RETRIES) {
          throw new PlumbusError(
            ErrorCode.Conflict,
            'Deepdub TTS client reset repeatedly during acquire',
          );
        }
      }
    } catch (error) {
      signal?.removeEventListener('abort', retire);
      this.#activeStreams.delete(streamEntry);
      if (retired || cancelSignal.aborted) {
        return;
      }
      throw error;
    }
    // Cancelled while connecting: nothing was requested, so the socket stays for reuse.
    if (retired || cancelSignal.aborted || !client) {
      signal?.removeEventListener('abort', retire);
      this.#activeStreams.delete(streamEntry);
      return;
    }

    console.info('[voice-tts] deepdub synthesis requested', {
      characters: text.length,
      model: options.model,
      locale: options.locale,
      via: 'sdk',
    });

    const runAttempt = (targetClient: DeepdubSdkClient): Promise<unknown> => {
      let abandonedForRetry = false;
      let settled = false;
      let rejectOnDisconnect: ((err: Error) => void) | undefined;
      const disconnectPromise = new Promise<never>((_resolve, reject) => {
        rejectOnDisconnect = reject;
      });
      void disconnectPromise.catch(() => undefined);

      const handleDisconnect = () => {
        if (settled || abandonedForRetry) return;
        abandonedForRetry = true;
        activeClient = undefined;
        rejectOnDisconnect?.(new Error('WebSocket is not connected. Call connect() first.'));
      };
      onClientDisconnect = handleDisconnect;

      const attemptOnChunk = (chunk: Uint8Array) => {
        if (abandonedForRetry) return;
        pushChunk(chunk);
      };

      const genPromise = this.#startGeneration(targetClient, text, options, attemptOnChunk);
      void genPromise.catch(() => undefined);

      return Promise.race([genPromise, disconnectPromise]).finally(() => {
        settled = true;
        if (activeClient === targetClient) {
          activeClient = undefined;
        }
        if (onClientDisconnect === handleDisconnect) {
          onClientDisconnect = undefined;
        }
      });
    };

    const generation = runAttempt(client)
      .then(() => {
        generationSettled = true;
        finished = true;
        wake?.();
      })
      .catch(async (error: unknown) => {
        const settle = (result?: Error) => {
          generationSettled = true;
          if (retired) return;
          failure = result;
          finished = true;
          wake?.();
        };
        if (retired || signal?.aborted) {
          settle();
          return;
        }
        if (!isDeepdubDisconnectedError(error)) {
          settle(error instanceof Error ? error : new Error(String(error)));
          return;
        }
        // Retrying re-synthesizes the whole utterance, so it is only safe
        // before any audio has been published — otherwise the listener would
        // hear the opening of the reply twice.
        if (firstChunkLogged) {
          settle(error instanceof Error ? error : new Error(String(error)));
          return;
        }
        let lastError = error instanceof Error ? error : new Error(String(error));
        let failedClient: DeepdubSdkClient | undefined = client;
        for (let attempt = 1; attempt <= RECONNECT_ATTEMPTS; attempt += 1) {
          if (attempt > 1) {
            await sleep(this.#reconnectDelayMs, cancelSignal);
          }
          if (cancelSignal.aborted || retired) {
            settle();
            return;
          }
          console.warn('[voice-tts] deepdub websocket dropped — reconnecting', {
            attempt,
            of: RECONNECT_ATTEMPTS,
            message: lastError.message,
          });
          activeClient = undefined;
          if (failedClient) {
            this.#resetClient(failedClient, 'disconnect');
            failedClient = undefined;
          }
          try {
            let retryClient: DeepdubSdkClient | undefined;
            let acquireSwaps = 0;
            while (!retired && !cancelSignal.aborted) {
              let candidate: DeepdubSdkClient | undefined;
              try {
                candidate = await raceWithAbort(this.#getClient(), cancelSignal);
              } catch (acquireError: unknown) {
                if (
                  acquireError instanceof DeepdubClientResetError &&
                  !retired &&
                  !cancelSignal.aborted
                ) {
                  acquireSwaps += 1;
                  if (acquireSwaps <= MAX_CLIENT_SWAP_RETRIES) {
                    continue;
                  }
                }
                throw acquireError;
              }
              if (!candidate || retired || cancelSignal.aborted) {
                settle();
                return;
              }
              if (this.#client === candidate) {
                retryClient = candidate;
                activeClient = retryClient;
                break;
              }
              acquireSwaps += 1;
              if (acquireSwaps > MAX_CLIENT_SWAP_RETRIES) {
                throw new PlumbusError(
                  ErrorCode.Conflict,
                  'Deepdub TTS client reset repeatedly during reconnect',
                );
              }
            }
            if (!retryClient || retired || cancelSignal.aborted) {
              settle();
              return;
            }
            failedClient = retryClient;
            await runAttempt(retryClient);
            settle();
            return;
          } catch (retryError: unknown) {
            activeClient = undefined;
            if (retired || cancelSignal.aborted) {
              settle();
              return;
            }
            lastError = retryError instanceof Error ? retryError : new Error(String(retryError));
            if (firstChunkLogged) {
              settle(lastError);
              return;
            }
          }
        }
        console.error('[voice-tts] deepdub reconnect gave up', {
          attempts: RECONNECT_ATTEMPTS,
          message: lastError.message,
        });
        settle(lastError);
      });

    try {
      while (true) {
        if (retired || signal?.aborted) return;
        if (queueHead < queue.length) {
          const chunk = queue[queueHead];
          queue[queueHead] = undefined;
          queueHead += 1;
          if (queueHead === queue.length) {
            queue.length = 0;
            queueHead = 0;
          } else if (queueHead >= 1024 && queueHead * 2 >= queue.length) {
            const remaining = queue.length - queueHead;
            for (let index = 0; index < remaining; index += 1) {
              queue[index] = queue[queueHead + index];
            }
            queue.length = remaining;
            queueHead = 0;
          }
          if (chunk) {
            yield chunk;
          }
          continue;
        }
        if (failure) throw failure;
        if (finished) break;
        await new Promise<void>((resolve) => {
          wake = resolve;
        });
        wake = undefined;
      }
      if (failure) throw failure;
      console.info('[voice-tts] deepdub synthesis finished', {
        producedAudio: firstChunkLogged,
        via: 'sdk',
      });
    } finally {
      if (!generationSettled) {
        retire();
      }
      queue.length = 0;
      queueHead = 0;
      signal?.removeEventListener('abort', retire);
      this.#activeStreams.delete(streamEntry);
      void generation.catch(() => undefined);
    }
  }

  abortGeneration(): void {}

  abortAll(): void {
    for (const stream of [...this.#activeStreams]) {
      stream.retire();
    }
  }

  async flush(): Promise<void> {
    this.#resetClient();
  }

  #clientGeneration = 0;

  #resetClient(expectedClient?: DeepdubSdkClient, reason: 'abort' | 'disconnect' = 'abort'): void {
    if (expectedClient !== undefined && this.#client !== expectedClient) {
      return;
    }
    this.#clientGeneration += 1;
    const client = this.#client;
    this.#client = undefined;
    this.#connectPromise = undefined;
    this.#lastUsedAt = 0;
    if (expectedClient === undefined) {
      for (const stream of [...this.#activeStreams]) {
        stream.retire();
      }
    } else if (client) {
      for (const stream of [...this.#activeStreams]) {
        if (stream.getClient() === client && !stream.isSettled()) {
          if (reason === 'disconnect') {
            stream.onClientDisconnect();
          } else {
            stream.retire();
          }
        }
      }
    }
    try {
      client?.disconnect?.();
    } catch {
      // ignore disconnect errors on a torn-down client
    }
  }

  /**
   * `async` is load-bearing. `generateToBuffer` → `generateTo` are plain
   * functions in @deepdub/node, and the readyState check throws
   * *synchronously*: `#startGeneration(...).catch(retry)` never attaches its
   * handler, so the throw escapes `synthesizeStream` and no reconnect runs —
   * which is why a dropped socket killed the session even with retries in
   * place. An async wrapper turns that throw into a rejection.
   */
  async #startGeneration(
    client: DeepdubSdkClient,
    text: string,
    options: TtsParams,
    onChunk: (chunk: Uint8Array) => void,
  ): Promise<unknown> {
    const result = await client.generateToBuffer(text, {
      ...options,
      headerless: true,
      onChunk,
    });
    this.#lastUsedAt = Date.now();
    return result;
  }

  usage() {
    if (this.#audioBytes === 0) {
      return [];
    }

    // PCM16 mono: 2 bytes per sample. The stream's rate is the configured
    // output rate; Deepdub's native rate (48 kHz) is the fallback.
    const sampleRate = resolveOutputSampleRate(this.voiceSlice.options);
    const seconds = this.#audioBytes / (2 * sampleRate);

    return [
      {
        provider: this.capabilities.id,
        kind: 'synthesize' as const,
        quantity: seconds,
        unit: 'seconds' as const,
        model:
          getVoiceModelOption(DEEPDUB_TTS_MODELS, this.voiceSlice.model)?.costModelKey ??
          DEEPDUB_TTS_MODELS[0]?.costModelKey ??
          'deepdub-phantom-x',
      },
    ];
  }

  #buildGenerationParams(params: unknown): TtsParams {
    const toneParams = isDeepdubToneParams(params) ? params : undefined;
    const generationParams: TtsParams = {
      voicePromptId: toneParams?.voiceId ?? this.voiceSlice.voiceId,
      model:
        toneParams?.model ?? this.voiceSlice.model ?? DEEPDUB_TTS_MODELS[0]?.id ?? 'dd-etts-3.3',
      locale: toneParams?.locale ?? this.voiceSlice.locale ?? 'en-US',
    };
    const targetGender =
      resolveDynamicGender(toneParams) ?? resolveDeepdubGender(this.voiceSlice.options);
    if (targetGender) {
      generationParams.targetGender = targetGender;
    }
    const accentControl = resolveDeepdubAccentControl(this.voiceSlice.options);
    if (accentControl) {
      generationParams.accentControl = accentControl;
    }
    if (toneParams) {
      generationParams.tempo = toneParams.tempo;
      generationParams.variance = toneParams.variance;
      generationParams.temperature = toneParams.temperature;
      generationParams.promptBoost = toneParams.promptBoost;
    }
    return generationParams;
  }

  async #getClient(): Promise<DeepdubSdkClient> {
    if (this.#client) {
      return this.#client;
    }
    if (this.#connectPromise) {
      return this.#connectPromise;
    }
    const generation = ++this.#clientGeneration;
    const connectPromise = (async () => {
      const factory = await resolveDeepdubClientFactory(this.credentials);
      if (generation !== this.#clientGeneration) {
        throw new DeepdubClientResetError();
      }
      const client = factory(this.credentials.apiKey ?? '', { protocol: 'websocket' });
      await client.connect();
      if (generation !== this.#clientGeneration) {
        try {
          client.disconnect?.();
        } catch {
          // ignore disconnect errors on an aborted connect race
        }
        throw new DeepdubClientResetError();
      }
      this.#client = client;
      this.#lastUsedAt = Date.now();
      return client;
    })();
    this.#connectPromise = connectPromise;
    try {
      return await connectPromise;
    } finally {
      if (this.#connectPromise === connectPromise) {
        this.#connectPromise = undefined;
      }
    }
  }
}

export const DEEPDUB_TTS_REGISTRATION: TTSProviderRegistration = {
  descriptor: DEEPDUB_TTS_DESCRIPTOR,
  pricing: DEEPDUB_VOICE_PRICING,
  create(credentials, voiceSlice) {
    return new DeepdubTTSProvider(credentials, voiceSlice);
  },
  async listVoices(credentials, modelId, _context) {
    const factory = await resolveDeepdubClientFactory(credentials);
    const client = factory(credentials.apiKey ?? '', {
      protocol: 'http',
      baseUrl: resolveDeepdubRestBaseUrl(credentials),
    });
    if (typeof client.listVoices !== 'function') {
      throw new PlumbusError(
        ErrorCode.DependencyViolation,
        'DeepdubClient.listVoices is unavailable',
      );
    }
    const payload = await client.listVoices();
    const record =
      payload && typeof payload === 'object' ? (payload as Record<string, unknown>) : {};
    const prompts = Array.isArray(record.voicePrompts) ? record.voicePrompts : [];
    return normalizeVoiceList({ voices: prompts }, { modelId });
  },
  clone: {
    capabilities: DEEPDUB_CLONE_CAPABILITIES,
    create(credentials) {
      return new DeepdubVoiceCloneProvider(credentials);
    },
    synthesizeWithVoiceReference: deepdubSynthesizeWithVoiceReference,
  },
};

function mapPace(pace: DeliveryTone['pace']): number {
  switch (pace) {
    case 'slow':
      return 0.85;
    case 'fast':
      return 1.15;
    default:
      return 1;
  }
}

function mapWarmth(warmth: DeliveryTone['warmth']): number {
  switch (warmth) {
    case 'low':
      return 0.2;
    case 'high':
      return 0.8;
    default:
      return 0.5;
  }
}

function mapEnergy(energy: DeliveryTone['energy']): number {
  switch (energy) {
    case 'low':
      return 0.25;
    case 'high':
      return 0.85;
    default:
      return 0.55;
  }
}

interface DeepdubToneParams {
  voiceId?: string;
  model?: string;
  tempo?: number;
  variance?: number;
  temperature?: number;
  promptBoost?: boolean;
  locale?: string;
  targetGender?: string;
  voiceReference?: string | Buffer | Uint8Array;
}

function isDeepdubToneParams(value: unknown): value is DeepdubToneParams {
  return typeof value === 'object' && value !== null;
}

function resolveDynamicGender(toneParams: DeepdubToneParams | undefined): string | undefined {
  const gender = toneParams?.targetGender;
  return typeof gender === 'string' && gender.length > 0 ? gender : undefined;
}

function resolveDeepdubGender(options: VoiceTtsConfig['options']): string | undefined {
  const configured = options?.targetGender;
  return typeof configured === 'string' && configured.length > 0 ? configured : undefined;
}

function resolveDeepdubAccentControl(
  options: VoiceTtsConfig['options'],
): TtsParams['accentControl'] {
  const configured = options?.accentControl;
  if (!configured || typeof configured !== 'object') {
    return undefined;
  }
  const record = configured as Record<string, unknown>;
  if (
    typeof record.accentBaseLocale === 'string' &&
    typeof record.accentLocale === 'string' &&
    typeof record.accentRatio === 'number'
  ) {
    return {
      accentBaseLocale: record.accentBaseLocale,
      accentLocale: record.accentLocale,
      accentRatio: record.accentRatio,
    };
  }
  return undefined;
}

function resolveVoiceReference(
  options: VoiceTtsConfig['options'],
  params: unknown,
): Buffer | Uint8Array | undefined {
  const fromParams =
    params && typeof params === 'object'
      ? (params as Record<string, unknown>).voiceReference
      : undefined;
  const raw = fromParams ?? options?.voiceReference;
  if (Buffer.isBuffer(raw) || raw instanceof Uint8Array) {
    return raw;
  }
  if (typeof raw === 'string' && raw.length > 0) {
    return Buffer.from(raw, 'base64');
  }
  return undefined;
}

/**
 * Reconnect spacing. Overridable through the provider credentials options —
 * the same seam `deepdubClientFactory` uses — so tests do not pay real seconds.
 */
function resolveReconnectDelayMs(credentials: VoiceProviderCredentials): number {
  const configured = (credentials.options as Record<string, unknown> | undefined)?.reconnectDelayMs;
  return typeof configured === 'number' && configured >= 0 ? configured : RECONNECT_DELAY_MS;
}

/** Output PCM rate for usage metering: the configured rate, else Deepdub's native 48 kHz. */
function resolveOutputSampleRate(options: VoiceTtsConfig['options']): number {
  const configured = options?.sampleRate;
  return typeof configured === 'number' && configured > 0 ? configured : 48_000;
}

/** Idle window before a socket is replaced rather than trusted. Test seam. */
function resolveIdleReconnectMs(credentials: VoiceProviderCredentials): number {
  const configured = (credentials.options as Record<string, unknown> | undefined)?.idleReconnectMs;
  return typeof configured === 'number' && configured >= 0 ? configured : IDLE_RECONNECT_MS;
}

/** Races a shared connection promise against a stream's cancellation signal without leaking rejections. */
function raceWithAbort<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T | undefined> {
  if (signal?.aborted) {
    void promise.catch(() => undefined);
    return Promise.resolve(undefined);
  }
  if (!signal) {
    return promise;
  }
  return new Promise<T | undefined>((resolve, reject) => {
    const onAbort = () => {
      resolve(undefined);
    };
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener('abort', onAbort);
        resolve(value);
      },
      (error: unknown) => {
        signal.removeEventListener('abort', onAbort);
        if (signal.aborted) {
          resolve(undefined);
          return;
        }
        reject(error);
      },
    );
  });
}

/** Abort-aware sleep: a barged-into turn must not wait out the backoff. */
async function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0 || signal?.aborted) {
    return;
  }
  await new Promise<void>((resolve) => {
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function isDeepdubDisconnectedError(error: unknown): boolean {
  return (
    error instanceof Error &&
    error.message.includes('WebSocket is not connected') &&
    error.message.includes('connect() first')
  );
}

export type { DeepdubClientFactory };
