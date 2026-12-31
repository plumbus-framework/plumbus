import { ErrorCode, PlumbusError } from '@plumbus/core/errors';
import { z } from '@plumbus/core/zod';
import {
  assertOkResponse,
  type DeliveryTone,
  decodeHexAudio,
  fetchCatalogJson,
  httpToWebSocketUrl,
  joinUrl,
  normalizeVoiceList,
  readResponseChunks,
  resolveTtsFetch,
  resolveTtsWebSocketFactory,
  socketMessageToString,
  type TTSFetch,
  type TTSProvider,
  type TTSProviderCapabilities,
  type TTSProviderRegistration,
  type TTSWebSocket,
  type VoiceProviderCredentials,
  type VoiceTtsConfig,
} from '@plumbus/voice/provider-kit';
import { createParser } from 'eventsource-parser';
import { MINIMAX_TTS_DESCRIPTOR, MINIMAX_TTS_MODELS } from './descriptor.js';
import { MINIMAX_VOICE_PRICING } from './pricing.js';

type MiniMaxStreamingMode = 'http' | 'websocket';

/** Default matches `@plumbus/voice` transport PCM (`pcm16-16k`) — runtime publishes raw PCM16. */
const DEFAULT_PCM_SAMPLE_RATE = 16_000;

const STREAMING_AUDIO_FORMATS = new Set(['mp3', 'pcm', 'flac', 'pcmu_raw', 'pcmu_wav', 'opus']);
const SAMPLE_RATES = new Set([8_000, 16_000, 22_050, 24_000, 32_000, 44_100]);
const BITRATES = new Set([32_000, 64_000, 128_000, 256_000]);
const CHANNELS = new Set([1, 2]);
const VOICE_MODIFY_SOUND_EFFECTS = new Set([
  'spacious_echo',
  'auditorium_echo',
  'lofi_telephone',
  'robotic',
]);

/** MiniMax API status_code sets (aligned with community minimax-speech-ts). */
const AUTH_STATUS_CODES = new Set([1004, 2042, 2049]);
const RATE_LIMIT_STATUS_CODES = new Set([1002, 1039, 1041, 2045, 2056]);
const VALIDATION_STATUS_CODES = new Set([
  1008, 1026, 1027, 1042, 1043, 1044, 2013, 2037, 2039, 2048, 20132,
]);

/**
 * Default idle timeout before a cached MiniMax WebSocket session is closed.
 * Set below MiniMax's 120 s server idle close to avoid racing a remote disconnect.
 */
const DEFAULT_WS_IDLE_TIMEOUT_MS = 90_000;
/** Default deadline for WebSocket open + connected_success + task_started handshake. */
const DEFAULT_WS_CONNECT_TIMEOUT_MS = 15_000;
/** Default per-message inactivity deadline while awaiting synthesis frames. */
const DEFAULT_WS_RESPONSE_TIMEOUT_MS = 30_000;
/** Maximum idle WebSocket sessions retained per provider instance (matches concurrency-2 prefetch). */
const MAX_IDLE_WS_SESSIONS = 2;
/**
 * How long a reused socket may stay silent after it is sent text. A connection the network
 * dropped without closing never answers; past this the text is sent again on a new socket.
 */
const REUSED_WS_FIRST_RESPONSE_TIMEOUT_MS = 3_000;
/**
 * Hard byte ceiling for buffered incoming WS frames while playback is blocked. Reading is
 * paused long before; this only stops a server that never pauses (over a minute of audio).
 */
const MAX_WS_QUEUE_BYTES = 32 * 1024 * 1024;
/** High-water mark (256 KiB) to pause the underlying WebSocket when supported. */
const WS_QUEUE_PAUSE_HIGH_WATER_BYTES = 256 * 1024;
/** Low-water mark (128 KiB) to resume the underlying WebSocket once drained. */
const WS_QUEUE_RESUME_LOW_WATER_BYTES = 128 * 1024;
/** MiniMax WebSocket frames must decode to a plain JSON object (not null, array, or primitive). */
const miniMaxWsFrameSchema = z.record(z.unknown());

class MiniMaxTTSProvider implements TTSProvider {
  readonly capabilities: TTSProviderCapabilities;
  readonly maxConcurrentSynthesis: number;
  #characters = 0;
  readonly usageIsCumulative = true;
  readonly #idleSessions: MiniMaxWsSession[] = [];
  readonly #activeRetires = new Set<() => void>();
  readonly #apiKey: string;
  readonly #baseUrl: string;
  readonly #groupId: string | undefined;
  readonly #streamingMode: MiniMaxStreamingMode;
  readonly #idleTimeoutMs: number;
  readonly #connectTimeoutMs: number;
  readonly #responseTimeoutMs: number;
  readonly #injectedFetch: TTSFetch | undefined;
  readonly #wsFactory: ReturnType<typeof resolveTtsWebSocketFactory>;
  readonly #voiceSlice: VoiceTtsConfig;

  constructor(credentials: VoiceProviderCredentials, voiceSlice: VoiceTtsConfig) {
    // Snapshot immutable provider config at construction so mutating caller objects
    // cannot drift mid-session or mismatch pooled WebSocket auth state.
    this.#apiKey = typeof credentials.apiKey === 'string' ? credentials.apiKey : '';
    this.#baseUrl =
      typeof credentials.baseUrl === 'string' && credentials.baseUrl.length > 0
        ? credentials.baseUrl
        : 'https://api.minimax.io';
    this.#groupId = resolveGroupId(credentials);
    this.#idleTimeoutMs = resolveIdleTimeoutMs(credentials);
    this.#connectTimeoutMs = resolvePositiveTimeoutMs(
      credentials,
      ['connectTimeoutMs', 'wsConnectTimeoutMs'],
      DEFAULT_WS_CONNECT_TIMEOUT_MS,
    );
    this.#responseTimeoutMs = resolvePositiveTimeoutMs(
      credentials,
      ['responseTimeoutMs', 'wsResponseTimeoutMs'],
      DEFAULT_WS_RESPONSE_TIMEOUT_MS,
    );
    const rawFetch = (credentials.options as { fetch?: TTSFetch } | undefined)?.fetch;
    this.#injectedFetch = typeof rawFetch === 'function' ? rawFetch : undefined;
    this.#wsFactory = resolveTtsWebSocketFactory(credentials);
    this.#voiceSlice = snapshotVoiceSlice(voiceSlice);
    this.#streamingMode = resolveStreamingMode(this.#voiceSlice.options);
    // Opt-in: it uses a second vendor connection and may bill a sentence that is never heard.
    const lookahead =
      this.#streamingMode === 'websocket' && this.#voiceSlice.options?.lookahead === true;
    this.maxConcurrentSynthesis = lookahead ? 2 : 1;
    this.capabilities = lookahead
      ? { ...MINIMAX_TTS_DESCRIPTOR, maxConcurrentSynthesis: 2 }
      : MINIMAX_TTS_DESCRIPTOR;
  }

  mapDeliveryTone(tone: DeliveryTone) {
    const model = this.#voiceSlice.model ?? MINIMAX_TTS_MODELS[0]?.id ?? 'speech-2.8-turbo';
    return {
      model,
      voiceId: this.#voiceSlice.voiceId,
      speed: mapPace(tone.pace),
      pitch: mapWarmth(tone.warmth),
      vol: mapEnergy(tone.energy),
      emotion: resolveMiniMaxEmotion(tone, model),
      languageBoost: resolveLanguageBoost(this.#voiceSlice),
    };
  }

  async *synthesizeStream(text: string, params: unknown, signal?: AbortSignal) {
    if (signal?.aborted) return;
    assertMiniMaxAudioOptions(this.#voiceSlice.options);
    const parsed = miniMaxToneParamsSchema.safeParse(params ?? {});
    if (!parsed.success) {
      throw new PlumbusError(ErrorCode.Validation, 'Invalid MiniMax TTS parameters');
    }
    const defaults = this.mapDeliveryTone({});
    const mapped = {
      model: parsed.data.model ?? defaults.model,
      voiceId: parsed.data.voiceId ?? defaults.voiceId,
      speed: parsed.data.speed ?? defaults.speed,
      pitch: parsed.data.pitch ?? defaults.pitch,
      vol: parsed.data.vol ?? defaults.vol,
      emotion: parsed.data.emotion ?? defaults.emotion,
      languageBoost: parsed.data.languageBoost ?? defaults.languageBoost,
    };
    const fallbackChars = text.length;
    let reportedChars = fallbackChars;
    this.#characters += fallbackChars;
    const applyUsageCharacters = (usageChars: number) => {
      this.#characters += usageChars - reportedChars;
      reportedChars = usageChars;
    };

    if (this.#streamingMode === 'websocket') {
      yield* this.synthesizeStreamWebSocket(text, mapped, applyUsageCharacters, signal);
      return;
    }
    yield* this.synthesizeStreamHttp(text, mapped, applyUsageCharacters, signal);
  }

  async *synthesizeStreamHttp(
    text: string,
    mapped: MiniMaxToneParams,
    applyUsageCharacters: (usageChars: number) => void,
    signal?: AbortSignal,
  ) {
    const request = resolveTtsFetch(
      this.#injectedFetch ? { options: { fetch: this.#injectedFetch } } : {},
    );
    const url = withMiniMaxGroupId(joinUrl(this.#baseUrl, 'v1/t2a_v2'), this.#groupId);
    const response = await request(url, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${this.#apiKey}`,
        'Content-Type': 'application/json',
        Accept: 'text/event-stream',
      },
      body: JSON.stringify(buildT2aRequestBody(text, mapped, this.#voiceSlice.options)),
      ...(signal ? { signal } : {}),
    });

    await assertOkResponse(response, url);
    yield* decodeMiniMaxEventStream(response, { onUsageCharacters: applyUsageCharacters }, signal);
  }

  async *synthesizeStreamWebSocket(
    text: string,
    mapped: MiniMaxToneParams,
    applyUsageCharacters: (usageChars: number) => void,
    signal?: AbortSignal,
  ) {
    const wsUrl = withMiniMaxGroupId(
      `${httpToWebSocketUrl(this.#baseUrl).replace(/\/+$/, '')}/ws/v1/t2a_v2`,
      this.#groupId,
    );
    const taskStartBody = buildT2aTaskStartBody(mapped, this.#voiceSlice.options);
    // Pool key deliberately excludes raw credentials (apiKey is immutable per provider instance).
    const sessionKey = JSON.stringify({ wsUrl, taskStartBody });
    const taskStartPayload = JSON.stringify({ event: 'task_start', ...taskStartBody });

    for (let attempt = 0; attempt < 2; attempt += 1) {
      if (signal?.aborted) return;

      const { session, reused } = this.#acquireWsSession(sessionKey, wsUrl, attempt > 0);
      let yieldedAudio = false;
      let completedCleanly = false;
      let retired = false;

      const retire = () => {
        if (retired) return;
        retired = true;
        session.close(false);
      };
      this.#activeRetires.add(retire);
      signal?.addEventListener('abort', retire, { once: true });

      try {
        await session.ensureStarted(taskStartPayload, signal, this.#connectTimeoutMs);
        if (signal?.aborted || retired) return;

        session.socket.send(JSON.stringify({ event: 'task_continue', text }));

        let responseTimeoutMs = reused
          ? Math.min(this.#responseTimeoutMs, REUSED_WS_FIRST_RESPONSE_TIMEOUT_MS)
          : this.#responseTimeoutMs;
        while (!signal?.aborted && !retired) {
          const message = await session.nextMessage(signal, responseTimeoutMs);
          responseTimeoutMs = this.#responseTimeoutMs;
          if (!message) {
            if (signal?.aborted || retired) return;
            throw new Error('MiniMax TTS websocket closed unexpectedly before synthesis completed');
          }
          assertMiniMaxBaseResp(message, 'TTS websocket');
          const event = typeof message.event === 'string' ? message.event : '';
          if (event === 'task_failed') {
            throwMiniMaxFailure('TTS websocket task failed', message);
          }
          if (event === 'task_finished' || event === 'task_finish') {
            maybeApplyUsageCharacters(message, applyUsageCharacters);
            // Server finished the task; let finally close the socket instead of reusing it.
            return;
          }
          const audio = getNestedString(message, ['data', 'audio']);
          const isContinuedResponse =
            event === 'task_continued' ||
            event === 'task_continue' ||
            (event === '' && (audio !== undefined || typeof message.is_final === 'boolean'));
          if (isContinuedResponse) {
            if (audio) {
              yieldedAudio = true;
              yield decodeHexAudio(audio);
            }
            maybeApplyUsageCharacters(message, applyUsageCharacters);
            if (message.is_final === true) {
              completedCleanly = true;
              return;
            }
          }
        }
        return;
      } catch (error) {
        session.close(false);
        if (signal?.aborted || retired) return;
        // Transparently reconnect once on a fresh socket if a cached idle socket went stale
        // (transport/close failure or silent timeout) before any audio was emitted.
        if (reused && !yieldedAudio && attempt === 0 && isRetryableStaleSocketError(error)) {
          continue;
        }
        throw error;
      } finally {
        signal?.removeEventListener('abort', retire);
        this.#activeRetires.delete(retire);
        if (
          completedCleanly &&
          !signal?.aborted &&
          !retired &&
          !session.isClosed &&
          !session.hasFailure
        ) {
          this.#releaseWsSession(session);
        } else {
          session.close(false);
        }
      }
    }
  }

  abortAll(): void {
    for (const retire of [...this.#activeRetires]) {
      retire();
    }
  }

  flush(): void {
    this.close();
  }

  close(): void {
    this.abortAll();
    while (this.#idleSessions.length > 0) {
      this.#idleSessions.pop()?.close(true);
    }
  }

  dispose(): void {
    this.close();
  }

  #acquireWsSession(
    sessionKey: string,
    wsUrl: string,
    forceFresh = false,
  ): { session: MiniMaxWsSession; reused: boolean } {
    // Prune closed/errored/expired sessions, close any whose voice/audio parameters changed,
    // and evict idle pooled sockets for this key when forcing a fresh reconnect on retry.
    let reusable: MiniMaxWsSession | undefined;
    for (let index = this.#idleSessions.length - 1; index >= 0; index -= 1) {
      const candidate = this.#idleSessions[index];
      if (!candidate) continue;
      if (!candidate.isReusable(this.#idleTimeoutMs)) {
        this.#idleSessions.splice(index, 1);
        candidate.close(false);
        continue;
      }
      if (candidate.key !== sessionKey) {
        this.#idleSessions.splice(index, 1);
        candidate.close(true);
        continue;
      }
      if (forceFresh) {
        this.#idleSessions.splice(index, 1);
        candidate.close(false);
        continue;
      }
      if (!reusable) {
        this.#idleSessions.splice(index, 1);
        candidate.clearIdleTimer();
        candidate.keepProcessAlive(true);
        reusable = candidate;
      }
    }

    if (reusable) {
      return { session: reusable, reused: true };
    }

    const socket = this.#wsFactory(wsUrl, {
      headers: { Authorization: `Bearer ${this.#apiKey}` },
    });
    return { session: new MiniMaxWsSession(sessionKey, socket), reused: false };
  }

  #releaseWsSession(session: MiniMaxWsSession): void {
    if (this.#idleTimeoutMs <= 0 || !session.isReusable(this.#idleTimeoutMs)) {
      session.close(true);
      return;
    }
    while (this.#idleSessions.length >= MAX_IDLE_WS_SESSIONS) {
      this.#idleSessions.shift()?.close(true);
    }
    this.#idleSessions.push(session);
    session.armIdleTimer(this.#idleTimeoutMs, () => {
      const idx = this.#idleSessions.indexOf(session);
      if (idx !== -1) {
        this.#idleSessions.splice(idx, 1);
      }
      session.close(true);
    });
  }

  usage() {
    if (this.#characters === 0) {
      return [];
    }

    return [
      {
        provider: this.capabilities.id,
        kind: 'synthesize' as const,
        quantity: this.#characters,
        unit: 'characters' as const,
        model:
          this.#voiceSlice.model === 'speech-2.8-hd'
            ? 'minimax-speech-2.8-hd'
            : 'minimax-speech-2.8-turbo',
      },
    ];
  }
}

export const MINIMAX_TTS_REGISTRATION: TTSProviderRegistration = {
  descriptor: MINIMAX_TTS_DESCRIPTOR,
  pricing: MINIMAX_VOICE_PRICING,
  create(credentials, voiceSlice) {
    return new MiniMaxTTSProvider(credentials, voiceSlice);
  },
  async listVoices(credentials, modelId, context) {
    const baseUrl = credentials.baseUrl ?? 'https://api.minimax.io';
    const payload = await fetchCatalogJson(
      credentials,
      context.fetcher,
      withMiniMaxGroupId(`${baseUrl}/v1/get_voice`, resolveGroupId(credentials)),
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ voice_type: 'all' }),
      },
    );
    const record =
      payload && typeof payload === 'object' ? (payload as Record<string, unknown>) : {};
    assertMiniMaxBaseResp(record, 'get_voice');
    const systemVoice = Array.isArray(record.system_voice) ? record.system_voice : [];
    const voiceCloning = Array.isArray(record.voice_cloning) ? record.voice_cloning : [];
    const voiceGeneration = Array.isArray(record.voice_generation) ? record.voice_generation : [];
    return normalizeVoiceList([...systemVoice, ...voiceCloning, ...voiceGeneration], { modelId });
  },
};

function resolveStreamingMode(options: VoiceTtsConfig['options']): MiniMaxStreamingMode {
  const configured = options?.streamingMode;
  return configured === 'websocket' ? 'websocket' : 'http';
}

function assertMiniMaxAudioOptions(options: VoiceTtsConfig['options']): void {
  const format = resolveAudioFormat(options).toLowerCase();
  if (format === 'wav') {
    throw new PlumbusError(
      ErrorCode.Validation,
      'MiniMax streaming TTS does not support wav format; use pcm, mp3, or flac.',
    );
  }
  if (!STREAMING_AUDIO_FORMATS.has(format)) {
    throw new PlumbusError(
      ErrorCode.Validation,
      `MiniMax audio format "${format}" is not supported for streaming.`,
      { format, supported: [...STREAMING_AUDIO_FORMATS] },
    );
  }

  const sampleRate = resolveSampleRate(options, DEFAULT_PCM_SAMPLE_RATE);
  if (!SAMPLE_RATES.has(sampleRate)) {
    throw new PlumbusError(
      ErrorCode.Validation,
      `MiniMax sampleRate ${sampleRate} is not supported.`,
      { sampleRate, supported: [...SAMPLE_RATES] },
    );
  }

  const channel = resolveChannel(options, 1);
  if (!CHANNELS.has(channel)) {
    throw new PlumbusError(
      ErrorCode.Validation,
      `MiniMax channel must be 1 or 2, got ${channel}.`,
      {
        channel,
      },
    );
  }

  if (format === 'mp3') {
    const bitrate = resolveBitrate(options, 128_000);
    if (!BITRATES.has(bitrate)) {
      throw new PlumbusError(
        ErrorCode.Validation,
        `MiniMax mp3 bitrate ${bitrate} is not supported.`,
        { bitrate, supported: [...BITRATES] },
      );
    }
  }

  assertVoiceModifyOptions(options);
}

function assertVoiceModifyOptions(options: VoiceTtsConfig['options']): void {
  const raw = options?.voiceModify;
  if (raw === undefined) {
    return;
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new PlumbusError(ErrorCode.Validation, 'MiniMax options.voiceModify must be an object.');
  }
  const soundEffects = (raw as Record<string, unknown>).soundEffects;
  const soundEffectsSnake = (raw as Record<string, unknown>).sound_effects;
  const effect =
    typeof soundEffects === 'string'
      ? soundEffects
      : typeof soundEffectsSnake === 'string'
        ? soundEffectsSnake
        : undefined;
  if (effect !== undefined && !VOICE_MODIFY_SOUND_EFFECTS.has(effect)) {
    throw new PlumbusError(
      ErrorCode.Validation,
      `MiniMax voiceModify.soundEffects "${effect}" is not supported.`,
      { soundEffects: effect, supported: [...VOICE_MODIFY_SOUND_EFFECTS] },
    );
  }
}

function withMiniMaxGroupId(url: string, groupId: string | undefined): string {
  if (!groupId) {
    return url;
  }
  const separator = url.includes('?') ? '&' : '?';
  return `${url}${separator}GroupId=${encodeURIComponent(groupId)}`;
}

function snapshotVoiceSlice(voiceSlice: VoiceTtsConfig): VoiceTtsConfig {
  if (!voiceSlice.options) {
    return { ...voiceSlice };
  }
  const rawVoiceModify = voiceSlice.options.voiceModify;
  const clonedVoiceModify =
    rawVoiceModify && typeof rawVoiceModify === 'object' && !Array.isArray(rawVoiceModify)
      ? { ...(rawVoiceModify as Record<string, unknown>) }
      : rawVoiceModify;
  return {
    ...voiceSlice,
    options: {
      ...voiceSlice.options,
      ...(rawVoiceModify !== undefined ? { voiceModify: clonedVoiceModify } : {}),
    },
  };
}

function resolveGroupId(credentials: VoiceProviderCredentials): string | undefined {
  const configured = credentials.options?.groupId;
  return typeof configured === 'string' && configured.length > 0 ? configured : undefined;
}

function buildT2aRequestBody(
  text: string,
  mapped: MiniMaxToneParams,
  options: VoiceTtsConfig['options'],
): Record<string, unknown> {
  const body: Record<string, unknown> = {
    model: mapped.model,
    text,
    stream: true,
    output_format: 'hex',
    stream_options: {
      exclude_aggregated_audio: true,
    },
    language_boost: mapped.languageBoost,
    voice_setting: buildVoiceSetting(mapped, options),
    audio_setting: buildAudioSetting(options),
  };
  const voiceModify = buildVoiceModify(options);
  if (voiceModify) {
    body.voice_modify = voiceModify;
  }
  return body;
}

function buildT2aTaskStartBody(
  mapped: MiniMaxToneParams,
  options: VoiceTtsConfig['options'],
): Record<string, unknown> {
  const body: Record<string, unknown> = {
    model: mapped.model,
    language_boost: mapped.languageBoost,
    voice_setting: buildVoiceSetting(mapped, options),
    audio_setting: buildAudioSetting(options),
  };
  const voiceModify = buildVoiceModify(options);
  if (voiceModify) {
    body.voice_modify = voiceModify;
  }
  return body;
}

function buildVoiceSetting(
  mapped: MiniMaxToneParams,
  options: VoiceTtsConfig['options'],
): Record<string, unknown> {
  const setting: Record<string, unknown> = {
    voice_id: mapped.voiceId,
    speed: mapped.speed,
    pitch: clampPitch(mapped.pitch),
    vol: mapped.vol,
    emotion: mapped.emotion,
  };
  const textNormalization = options?.textNormalization;
  if (typeof textNormalization === 'boolean') {
    setting.text_normalization = textNormalization;
  }
  return setting;
}

function buildVoiceModify(options: VoiceTtsConfig['options']): Record<string, unknown> | undefined {
  const raw = options?.voiceModify;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return undefined;
  }
  const record = raw as Record<string, unknown>;
  const modify: Record<string, unknown> = {};
  if (typeof record.pitch === 'number') {
    modify.pitch = record.pitch;
  }
  if (typeof record.intensity === 'number') {
    modify.intensity = record.intensity;
  }
  if (typeof record.timbre === 'number') {
    modify.timbre = record.timbre;
  }
  const soundEffects =
    typeof record.soundEffects === 'string'
      ? record.soundEffects
      : typeof record.sound_effects === 'string'
        ? record.sound_effects
        : undefined;
  if (soundEffects) {
    modify.sound_effects = soundEffects;
  }
  return Object.keys(modify).length > 0 ? modify : undefined;
}

function buildAudioSetting(options: VoiceTtsConfig['options']) {
  const format = resolveAudioFormat(options);
  const setting: {
    sample_rate: number;
    format: string;
    channel: number;
    bitrate?: number;
    force_cbr?: boolean;
  } = {
    sample_rate: resolveSampleRate(options, DEFAULT_PCM_SAMPLE_RATE),
    format,
    channel: resolveChannel(options, 1),
  };
  if (format === 'mp3') {
    setting.bitrate = resolveBitrate(options, 128_000);
  }
  const forceCbr = options?.forceCbr;
  if (typeof forceCbr === 'boolean') {
    setting.force_cbr = forceCbr;
  }
  return setting;
}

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
      return clampPitch(-2);
    case 'high':
      return clampPitch(2);
    default:
      return clampPitch(0);
  }
}

/** MiniMax pitch is an integer semitone offset in [-12, 12]. */
function clampPitch(value: number): number;
function clampPitch(value: number | undefined): number | undefined;
function clampPitch(value: number | undefined): number | undefined {
  if (typeof value !== 'number' || Number.isNaN(value)) {
    return undefined;
  }
  return Math.max(-12, Math.min(12, Math.round(value)));
}

function mapEnergy(energy: DeliveryTone['energy']): number {
  switch (energy) {
    case 'low':
      return 0.8;
    case 'high':
      return 1.2;
    default:
      return 1;
  }
}

const miniMaxToneParamsSchema = z.object({
  model: z.string().min(1).optional(),
  voiceId: z.string().min(1).optional(),
  speed: z.number().finite().optional(),
  pitch: z.number().finite().optional(),
  vol: z.number().finite().optional(),
  emotion: z.string().optional(),
  languageBoost: z.string().optional(),
});

type MiniMaxToneParams = ReturnType<MiniMaxTTSProvider['mapDeliveryTone']>;

function resolveMiniMaxEmotion(tone: DeliveryTone, model: string | undefined): string | undefined {
  const explicit = normalizeEmotionLabel(tone.emotion, model);
  if (explicit) {
    return explicit;
  }
  if (tone.energy === 'high') {
    return 'happy';
  }
  if (tone.energy === 'low' || tone.warmth === 'high') {
    return 'calm';
  }
  return undefined;
}

function normalizeEmotionLabel(
  emotion: string | undefined,
  model: string | undefined,
): string | undefined {
  if (!emotion) {
    return undefined;
  }

  const candidate = emotion.toLowerCase().trim();
  if (!SUPPORTED_MINIMAX_EMOTIONS.has(candidate)) {
    return undefined;
  }
  if (SPEECH_26_ONLY_EMOTIONS.has(candidate) && !isSpeech26Model(model)) {
    return undefined;
  }
  return candidate;
}

function isSpeech26Model(model: string | undefined): boolean {
  return typeof model === 'string' && model.startsWith('speech-2.6');
}

interface MiniMaxStreamHooks {
  onUsageCharacters?: (usageChars: number) => void;
}

async function* decodeMiniMaxEventStream(
  response: Parameters<typeof readResponseChunks>[0],
  hooks: MiniMaxStreamHooks = {},
  signal?: AbortSignal,
): AsyncIterable<Uint8Array> {
  const pendingEvents: string[] = [];
  const decoder = new TextDecoder('utf-8');
  const parser = createParser({
    onEvent(event) {
      if (event.data) {
        pendingEvents.push(event.data);
      }
    },
  });

  for await (const chunk of readResponseChunks(response)) {
    if (signal?.aborted) return;
    parser.feed(decoder.decode(chunk, { stream: true }));
    while (pendingEvents.length > 0) {
      if (signal?.aborted) return;
      const data = pendingEvents.shift();
      if (!data || data === '[DONE]') continue;
      const audio = decodeMiniMaxSseData(data, hooks);
      if (audio) {
        yield audio;
      }
    }
  }
  const trailing = decoder.decode();
  if (trailing && !signal?.aborted) {
    parser.feed(trailing);
    while (pendingEvents.length > 0) {
      if (signal?.aborted) return;
      const data = pendingEvents.shift();
      if (!data || data === '[DONE]') continue;
      const audio = decodeMiniMaxSseData(data, hooks);
      if (audio) {
        yield audio;
      }
    }
  }
}

function resolveLanguageBoost(voiceSlice: VoiceTtsConfig): string | undefined {
  const configured = voiceSlice.options?.languageBoost;
  if (typeof configured === 'string' && configured.length > 0) {
    return configured;
  }
  return voiceSlice.locale?.startsWith('he') ? 'Hebrew' : undefined;
}

function decodeMiniMaxSseData(
  data: string,
  hooks: MiniMaxStreamHooks = {},
): Uint8Array | undefined {
  let payload: Record<string, unknown>;
  try {
    payload = JSON.parse(data) as Record<string, unknown>;
  } catch {
    return undefined;
  }

  assertMiniMaxBaseResp(payload, 'TTS stream');

  const dataField =
    payload.data && typeof payload.data === 'object'
      ? (payload.data as Record<string, unknown>)
      : undefined;
  const status = typeof dataField?.status === 'number' ? dataField.status : undefined;

  // status 2 = synthesis completed (metadata / aggregated audio). Never play it.
  if (status === 2) {
    maybeApplyUsageCharacters(payload, hooks.onUsageCharacters);
    return undefined;
  }

  // Only status 1 chunks carry playable stream audio (matches MiniMax + community SDK).
  if (status !== 1) {
    return undefined;
  }

  const audio =
    typeof dataField?.audio === 'string' && dataField.audio.length > 0
      ? dataField.audio
      : undefined;
  return audio ? decodeHexAudio(audio) : undefined;
}

function assertMiniMaxBaseResp(payload: Record<string, unknown>, label: string): void {
  const baseResp = payload.base_resp;
  if (!baseResp || typeof baseResp !== 'object') {
    return;
  }
  const statusCode = (baseResp as Record<string, unknown>).status_code;
  if (typeof statusCode !== 'number' || statusCode === 0) {
    return;
  }
  throwMiniMaxFailure(label, payload);
}

function throwMiniMaxFailure(label: string, payload: Record<string, unknown>): never {
  const baseResp =
    payload.base_resp && typeof payload.base_resp === 'object'
      ? (payload.base_resp as Record<string, unknown>)
      : {};
  const statusCode = typeof baseResp.status_code === 'number' ? baseResp.status_code : undefined;
  const statusMsg = typeof baseResp.status_msg === 'string' ? baseResp.status_msg : undefined;
  const { code, category } = mapMiniMaxStatusCode(statusCode);
  throw new PlumbusError(code, `MiniMax ${label} failed`, {
    statusCode,
    details: statusMsg,
    category,
    event: typeof payload.event === 'string' ? payload.event : undefined,
    traceId: typeof payload.trace_id === 'string' ? payload.trace_id : undefined,
  });
}

function mapMiniMaxStatusCode(statusCode: number | undefined): {
  code: ErrorCode;
  category: 'auth' | 'rateLimit' | 'validation' | 'api';
} {
  if (typeof statusCode === 'number' && AUTH_STATUS_CODES.has(statusCode)) {
    return { code: ErrorCode.Unauthorized, category: 'auth' };
  }
  if (typeof statusCode === 'number' && VALIDATION_STATUS_CODES.has(statusCode)) {
    return { code: ErrorCode.Validation, category: 'validation' };
  }
  if (typeof statusCode === 'number' && RATE_LIMIT_STATUS_CODES.has(statusCode)) {
    return { code: ErrorCode.Internal, category: 'rateLimit' };
  }
  return { code: ErrorCode.Internal, category: 'api' };
}

function maybeApplyUsageCharacters(
  payload: Record<string, unknown>,
  onUsageCharacters?: (usageChars: number) => void,
): void {
  if (!onUsageCharacters) {
    return;
  }
  const usage = getNestedNumber(payload, ['extra_info', 'usage_characters']);
  if (usage !== undefined) {
    onUsageCharacters(usage);
  }
}

function getNestedString(payload: Record<string, unknown>, path: string[]): string | undefined {
  let current: unknown = payload;
  for (const segment of path) {
    if (!current || typeof current !== 'object') {
      return undefined;
    }
    current = (current as Record<string, unknown>)[segment];
  }
  return typeof current === 'string' && current.length > 0 ? current : undefined;
}

function getNestedNumber(payload: Record<string, unknown>, path: string[]): number | undefined {
  let current: unknown = payload;
  for (const segment of path) {
    if (!current || typeof current !== 'object') {
      return undefined;
    }
    current = (current as Record<string, unknown>)[segment];
  }
  return typeof current === 'number' && Number.isFinite(current) ? current : undefined;
}

function resolveSampleRate(options: VoiceTtsConfig['options'], fallback: number): number {
  const configured = options?.sampleRate;
  return typeof configured === 'number' ? configured : fallback;
}

function resolveBitrate(options: VoiceTtsConfig['options'], fallback: number): number {
  const configured = options?.bitrate;
  return typeof configured === 'number' ? configured : fallback;
}

function resolveChannel(options: VoiceTtsConfig['options'], fallback: number): number {
  const configured = options?.channel;
  return typeof configured === 'number' ? configured : fallback;
}

function resolveAudioFormat(options: VoiceTtsConfig['options']): string {
  const configured = options?.format;
  return typeof configured === 'string' && configured.length > 0 ? configured : 'pcm';
}

function resolveIdleTimeoutMs(credentials: VoiceProviderCredentials): number {
  const options = credentials.options as Record<string, unknown> | undefined;
  const configured = options?.idleTimeoutMs ?? options?.idleReconnectMs;
  return typeof configured === 'number' && Number.isFinite(configured) && configured >= 0
    ? configured
    : DEFAULT_WS_IDLE_TIMEOUT_MS;
}

function resolvePositiveTimeoutMs(
  credentials: VoiceProviderCredentials,
  keys: readonly string[],
  fallback: number,
): number {
  const options = credentials.options as Record<string, unknown> | undefined;
  for (const key of keys) {
    const configured = options?.[key];
    if (typeof configured === 'number' && Number.isFinite(configured) && configured > 0) {
      return configured;
    }
  }
  return fallback;
}

function isRetryableStaleSocketError(error: unknown): boolean {
  if (error instanceof PlumbusError) {
    // Only a silent timeout on a reused socket indicates a dead/half-open connection.
    // Application-level MiniMax API errors (auth, rateLimit e.g. 1002, validation, api),
    // protocol parse errors, and backpressure errors must never trigger a retry.
    return error.metadata?.category === 'timeout';
  }
  return true;
}

function rawMessageByteLength(data: unknown): number {
  if (typeof data === 'string') {
    return Buffer.byteLength(data, 'utf8');
  }
  if (Buffer.isBuffer(data) || data instanceof Uint8Array) {
    return data.byteLength;
  }
  if (Array.isArray(data)) {
    let total = 0;
    for (const chunk of data) {
      total +=
        chunk instanceof Uint8Array ? chunk.byteLength : Buffer.byteLength(String(chunk), 'utf8');
    }
    return total;
  }
  if (data instanceof ArrayBuffer) {
    return data.byteLength;
  }
  return 0;
}

class MiniMaxWsSession {
  readonly key: string;
  readonly socket: TTSWebSocket;
  readonly #queue: Array<{ message: Record<string, unknown>; bytes: number }> = [];
  #queuedBytes = 0;
  #paused = false;
  #opened = false;
  #started = false;
  #closed = false;
  #failure: Error | undefined;
  #openResolve: (() => void) | undefined;
  #openReject: ((error: Error) => void) | undefined;
  #msgNotify: (() => void) | undefined;
  #idleTimer: ReturnType<typeof setTimeout> | undefined;
  #lastUsedAt = 0;
  #onIdleInvalidated: (() => void) | undefined;

  constructor(key: string, socket: TTSWebSocket) {
    this.key = key;
    this.socket = socket;

    socket.on('open', () => {
      this.#opened = true;
      this.#openResolve?.();
      this.#openResolve = undefined;
      this.#openReject = undefined;
    });

    socket.on('message', (data) => {
      if (this.#closed) return;
      const frameBytes = rawMessageByteLength(data);
      if (this.#queue.length > 0 && this.#queuedBytes + frameBytes > MAX_WS_QUEUE_BYTES) {
        const overflowError = new PlumbusError(
          ErrorCode.Internal,
          'MiniMax TTS websocket incoming frame buffer exceeded limit',
          {
            category: 'backpressure',
            maxQueueBytes: MAX_WS_QUEUE_BYTES,
            queuedBytes: this.#queuedBytes,
            frameBytes,
          },
        );
        this.#failure = overflowError;
        this.close(false);
        return;
      }
      let parsedRaw: unknown;
      try {
        parsedRaw = JSON.parse(socketMessageToString(data));
      } catch (err) {
        this.#failure = new PlumbusError(
          ErrorCode.Internal,
          'MiniMax TTS websocket received invalid JSON frame',
          {
            category: 'protocol',
            details: err instanceof Error ? err.message : String(err),
          },
        );
        this.close(false);
        return;
      }

      const validated = miniMaxWsFrameSchema.safeParse(parsedRaw);
      if (!validated.success) {
        this.#failure = new PlumbusError(
          ErrorCode.Internal,
          'MiniMax TTS websocket received non-object JSON frame',
          {
            category: 'protocol',
            details: validated.error.message,
          },
        );
        this.close(false);
        return;
      }

      this.#queue.push({ message: validated.data, bytes: frameBytes });
      this.#queuedBytes += frameBytes;
      if (!this.#paused && this.#queuedBytes >= WS_QUEUE_PAUSE_HIGH_WATER_BYTES) {
        this.#paused = true;
        try {
          this.socket.pause?.();
        } catch {
          // Socket may not support pause or may already be closing
        }
      }
      this.#wakeMessage();
    });

    socket.on('close', () => {
      this.#closed = true;
      const onIdleInvalidated = this.#onIdleInvalidated;
      this.clearIdleTimer();
      this.#openReject?.(new Error('MiniMax websocket closed before opening'));
      this.#openResolve = undefined;
      this.#openReject = undefined;
      this.#wakeMessage();
      onIdleInvalidated?.();
    });

    socket.on('error', (error) => {
      this.#failure = error;
      const onIdleInvalidated = this.#onIdleInvalidated;
      this.clearIdleTimer();
      this.#openReject?.(new Error(`MiniMax websocket failed to connect: ${error.message}`));
      this.#openResolve = undefined;
      this.#openReject = undefined;
      this.#wakeMessage();
      onIdleInvalidated?.();
    });
  }

  get isClosed(): boolean {
    return this.#closed;
  }

  get hasFailure(): boolean {
    return this.#failure !== undefined;
  }

  isReusable(idleTimeoutMs: number): boolean {
    if (
      idleTimeoutMs <= 0 ||
      this.#closed ||
      this.#failure !== undefined ||
      !this.#started ||
      this.#queue.length > 0
    ) {
      return false;
    }
    if (this.#lastUsedAt > 0 && Date.now() - this.#lastUsedAt >= idleTimeoutMs) {
      return false;
    }
    return true;
  }

  armIdleTimer(timeoutMs: number, onExpire: () => void): void {
    this.clearIdleTimer();
    this.#lastUsedAt = Date.now();
    this.#onIdleInvalidated = onExpire;
    const timer = setTimeout(() => {
      this.#idleTimer = undefined;
      this.#onIdleInvalidated = undefined;
      onExpire();
    }, timeoutMs);
    timer.unref?.();
    this.#idleTimer = timer;
    this.keepProcessAlive(false);
  }

  /** An idle pooled socket must not hold a finished process open (`ws` sockets only). */
  keepProcessAlive(keep: boolean): void {
    const raw = (this.socket as { _socket?: { ref?(): void; unref?(): void } | null })._socket;
    if (keep) raw?.ref?.();
    else raw?.unref?.();
  }

  clearIdleTimer(): void {
    if (this.#idleTimer) {
      clearTimeout(this.#idleTimer);
      this.#idleTimer = undefined;
    }
    this.#onIdleInvalidated = undefined;
  }

  async ensureStarted(
    taskStartPayload: string,
    signal?: AbortSignal,
    connectTimeoutMs?: number,
  ): Promise<void> {
    if (this.#started) {
      return;
    }
    const deadline =
      typeof connectTimeoutMs === 'number' &&
      Number.isFinite(connectTimeoutMs) &&
      connectTimeoutMs > 0
        ? Date.now() + connectTimeoutMs
        : undefined;
    const remainingMs = (): number | undefined => {
      if (deadline === undefined) return undefined;
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        const timeoutError = new PlumbusError(
          ErrorCode.Internal,
          'MiniMax TTS websocket handshake timed out',
          { category: 'timeout', timeoutMs: connectTimeoutMs },
        );
        this.#failure = timeoutError;
        this.close(false);
        throw timeoutError;
      }
      return remaining;
    };

    await this.#waitForOpen(signal, remainingMs());
    if (signal?.aborted) {
      return;
    }

    while (!signal?.aborted) {
      const message = await this.nextMessage(signal, remainingMs());
      if (!message) {
        if (signal?.aborted) return;
        throw new Error('MiniMax websocket closed before connected_success');
      }
      assertMiniMaxBaseResp(message, 'TTS websocket');
      const event = typeof message.event === 'string' ? message.event : '';
      if (event === 'task_failed') {
        throwMiniMaxFailure('TTS websocket task failed', message);
      }
      if (event === 'connected_success') {
        break;
      }
    }

    if (signal?.aborted) {
      return;
    }

    this.socket.send(taskStartPayload);

    while (!signal?.aborted) {
      const message = await this.nextMessage(signal, remainingMs());
      if (!message) {
        if (signal?.aborted) return;
        throw new Error('MiniMax websocket closed before task_started');
      }
      assertMiniMaxBaseResp(message, 'TTS websocket');
      const event = typeof message.event === 'string' ? message.event : '';
      if (event === 'task_failed') {
        throwMiniMaxFailure('TTS websocket task failed', message);
      }
      if (event === 'task_started') {
        this.#started = true;
        return;
      }
    }
  }

  async nextMessage(
    signal?: AbortSignal,
    timeoutMs?: number,
  ): Promise<Record<string, unknown> | undefined> {
    while (!signal?.aborted) {
      if (this.#queue.length > 0) {
        const entry = this.#queue.shift();
        if (entry) {
          this.#queuedBytes = Math.max(0, this.#queuedBytes - entry.bytes);
          if (
            this.#paused &&
            !this.#closed &&
            this.#queuedBytes <= WS_QUEUE_RESUME_LOW_WATER_BYTES
          ) {
            this.#paused = false;
            try {
              this.socket.resume?.();
            } catch {
              // Socket may already be closing
            }
          }
          return entry.message;
        }
      }
      if (this.#failure) {
        throw this.#failure;
      }
      if (this.#closed) {
        return undefined;
      }
      let timedOut = false;
      await new Promise<void>((resolve) => {
        let timer: ReturnType<typeof setTimeout> | undefined;
        const finish = () => {
          if (timer) {
            clearTimeout(timer);
            timer = undefined;
          }
          signal?.removeEventListener('abort', onAbort);
          if (this.#msgNotify === finish) {
            this.#msgNotify = undefined;
          }
          resolve();
        };
        const onAbort = () => finish();
        this.#msgNotify = finish;
        signal?.addEventListener('abort', onAbort, { once: true });
        if (typeof timeoutMs === 'number' && Number.isFinite(timeoutMs) && timeoutMs > 0) {
          timer = setTimeout(() => {
            timedOut = true;
            finish();
          }, timeoutMs);
          timer.unref?.();
        }
      });
      if (timedOut && !signal?.aborted) {
        const timeoutError = new PlumbusError(
          ErrorCode.Internal,
          'MiniMax TTS websocket response timed out',
          { category: 'timeout', timeoutMs },
        );
        this.#failure = timeoutError;
        this.close(false);
        throw timeoutError;
      }
    }
    return undefined;
  }

  close(sendTaskFinish: boolean): void {
    this.clearIdleTimer();
    if (this.#closed) {
      return;
    }
    if (sendTaskFinish && this.#started && !this.#failure) {
      try {
        this.socket.send(JSON.stringify({ event: 'task_finish' }));
      } catch {
        // Socket may already be closing
      }
    }
    this.#closed = true;
    if (this.#paused) {
      this.#paused = false;
      try {
        this.socket.resume?.();
      } catch {
        // Socket may already be closing
      }
    }
    this.#queue.length = 0;
    this.#queuedBytes = 0;
    this.#openReject?.(new Error('MiniMax websocket closed before opening'));
    this.#openResolve = undefined;
    this.#openReject = undefined;
    this.#wakeMessage();
    try {
      this.socket.close();
    } catch {
      // Already closed
    }
  }

  #waitForOpen(signal?: AbortSignal, timeoutMs?: number): Promise<void> {
    if (this.#opened || signal?.aborted) {
      return Promise.resolve();
    }
    if (this.#failure) {
      return Promise.reject(
        new Error(`MiniMax websocket failed to connect: ${this.#failure.message}`),
      );
    }
    if (this.#closed) {
      return Promise.reject(new Error('MiniMax websocket closed before opening'));
    }

    return new Promise<void>((resolve, reject) => {
      let settled = false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const finish = (err?: Error) => {
        if (settled) return;
        settled = true;
        if (timer) {
          clearTimeout(timer);
          timer = undefined;
        }
        signal?.removeEventListener('abort', onAbort);
        if (this.#openResolve === onOpen) this.#openResolve = undefined;
        if (this.#openReject === onError) this.#openReject = undefined;
        if (err) reject(err);
        else resolve();
      };
      const onOpen = () => finish();
      const onError = (err: Error) => finish(err);
      const onAbort = () => finish();
      this.#openResolve = onOpen;
      this.#openReject = onError;
      signal?.addEventListener('abort', onAbort, { once: true });
      if (typeof timeoutMs === 'number' && Number.isFinite(timeoutMs) && timeoutMs > 0) {
        timer = setTimeout(() => {
          const timeoutError = new PlumbusError(
            ErrorCode.Internal,
            'MiniMax TTS websocket connection timed out',
            { category: 'timeout', timeoutMs },
          );
          this.#failure = timeoutError;
          finish(timeoutError);
          this.close(false);
        }, timeoutMs);
        timer.unref?.();
      }
    });
  }

  #wakeMessage(): void {
    const notify = this.#msgNotify;
    this.#msgNotify = undefined;
    notify?.();
  }
}

const SPEECH_26_ONLY_EMOTIONS = new Set(['fluent', 'whisper']);

const SUPPORTED_MINIMAX_EMOTIONS = new Set([
  'happy',
  'sad',
  'angry',
  'fearful',
  'disgusted',
  'surprised',
  'calm',
  'fluent',
  'whisper',
]);
