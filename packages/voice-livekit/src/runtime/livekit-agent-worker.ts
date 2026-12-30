import { createPcmAudioPublisher } from '../audio-output/index.js';
import { randomUUID } from 'node:crypto';
import { createVoiceEventSender } from '../event-data/index.js';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  AgentServer,
  AutoSubscribe,
  defineAgent,
  initializeLogger,
  type JobContext,
  ServerOptions,
} from '@livekit/agents';
import {
  AudioSource,
  LocalAudioTrack,
  type RemoteTrack,
  type Room,
  RoomEvent,
  TrackKind,
  TrackPublishOptions,
} from '@livekit/rtc-node';
import { ErrorCode, PlumbusError } from '@plumbus/core/sdk';
import { createExecutionContext } from '@plumbus/core/runtime';
import {
  createSTTProvider,
  createTTSProvider,
  type VoiceProviderRegistry,
  VoiceSessionController,
  validateVoiceProviders,
} from '@plumbus/voice/session';
import {
  createVoiceSessionBudget,
  readNoiseCancellationFromTransportOptions,
  type TransportProvider,
  type TransportProviderSession,
  type VoiceDefinition,
  type VoiceProvidersConfig,
  type VoiceSessionBudgetConfig,
} from '@plumbus/voice/provider-kit';
import { DEFAULT_AGENT_AUDIO_TRACK_NAME } from '../client/session-helpers.js';
import { recordLiveKitTransportCost } from '../cost/record-livekit-transport.js';
import { createInboundAudioStream } from '../noise-cancellation/create-inbound-audio-stream.js';
import type { StartVoiceAgentWorkerOptions, VoiceAgentWorkerHandle } from '../types.js';
import { consumeAudioStream } from './consume-audio-stream.js';
import {
  buildBrainInputFromParticipantContext,
  parseLiveKitParticipantContext,
} from './parse-participant-context.js';

export type { StartVoiceAgentWorkerOptions, VoiceAgentWorkerHandle } from '../types.js';

const activeSessions = new Set<VoiceSessionController>();

let liveKitAgentLoggerReady = false;

export function ensureLiveKitAgentLogger(): void {
  if (liveKitAgentLoggerReady) {
    return;
  }
  initializeLogger({
    pretty: process.env.NODE_ENV !== 'production',
    level: process.env.LIVEKIT_LOG_LEVEL ?? 'info',
  });
  liveKitAgentLoggerReady = true;
}

export function resetLiveKitAgentLoggerForTests(): void {
  liveKitAgentLoggerReady = false;
}

export interface VoiceAgentEntryOptions {
  voice: VoiceDefinition;
  providers: VoiceProvidersConfig;
  createDependencies: NonNullable<StartVoiceAgentWorkerOptions['createDependencies']>;
  sessionBudget?: VoiceSessionBudgetConfig;
  registry?: VoiceProviderRegistry;
}

interface VoiceAgentRuntimeConfig {
  voice: VoiceDefinition;
  providers: VoiceProvidersConfig;
  createDependencies: NonNullable<StartVoiceAgentWorkerOptions['createDependencies']>;
  sessionBudget?: VoiceSessionBudgetConfig;
  registry: VoiceProviderRegistry;
}

const voiceAgentConfigs = new Map<string, VoiceAgentRuntimeConfig>();

export const PLUMBUS_VOICE_AGENT_BOOTSTRAP_MODULE_ENV = 'PLUMBUS_VOICE_AGENT_BOOTSTRAP_MODULE';

let bootstrapInFlight: Promise<void> | undefined;

export function resetVoiceAgentConfigsForTests(): void {
  voiceAgentConfigs.clear();
  bootstrapInFlight = undefined;
}

function buildVoiceAgentRuntimeConfig(options: VoiceAgentEntryOptions): VoiceAgentRuntimeConfig {
  if (!options.registry) {
    throw new PlumbusError(
      ErrorCode.DependencyViolation,
      'Voice agent entry requires an explicit provider registry',
    );
  }
  return {
    voice: options.voice,
    providers: options.providers,
    createDependencies: options.createDependencies,
    sessionBudget: options.sessionBudget,
    registry: assertLiveKitTransport(options.registry),
  };
}

function assertLiveKitTransport(registry: VoiceProviderRegistry): VoiceProviderRegistry {
  if (registry.transport.has('livekit')) {
    return registry;
  }
  throw new PlumbusError(
    ErrorCode.DependencyViolation,
    'LiveKit worker registry must include transport.livekit (LIVEKIT_TRANSPORT_REGISTRATION)',
    { installPackage: '@plumbus/voice-livekit' },
  );
}

function resolveAgentProviderRegistry(existing?: VoiceProviderRegistry): VoiceProviderRegistry {
  if (!existing) {
    throw new PlumbusError(
      ErrorCode.DependencyViolation,
      'LiveKit worker requires an explicit registry (pass LIVEKIT_TRANSPORT_REGISTRATION and STT/TTS registrations via createProviderRegistry, or export voiceProviderRegistry from app/voice/registry.ts)',
    );
  }
  return assertLiveKitTransport(existing);
}

export function resolveVoiceAgentConfig(agentName: string | undefined): VoiceAgentRuntimeConfig {
  if (agentName) {
    const named = voiceAgentConfigs.get(agentName);
    if (named) {
      return named;
    }
  }

  if (voiceAgentConfigs.size === 1) {
    const only = voiceAgentConfigs.values().next().value;
    if (only) {
      return only;
    }
  }

  throw new PlumbusError(
    ErrorCode.DependencyViolation,
    'Voice agent runtime is not configured for this agent dispatch',
    { agentName },
  );
}

interface VoiceAgentBootstrapPayload {
  voices: VoiceDefinition[];
  providers: VoiceProvidersConfig;
  createDependencies: NonNullable<StartVoiceAgentWorkerOptions['createDependencies']>;
  sessionBudget?: VoiceSessionBudgetConfig;
  registry?: VoiceProviderRegistry;
}

async function registerVoiceAgentBootstrapPayload(
  payload: VoiceAgentBootstrapPayload,
): Promise<void> {
  const registry = resolveAgentProviderRegistry(payload.registry);
  const validation = validateVoiceProviders({
    voices: payload.voices,
    providers: payload.providers,
    registry,
  });
  if (!validation.ok) {
    const detail = validation.issues.map((issue) => issue.message).join('; ');
    throw new PlumbusError(
      ErrorCode.Validation,
      `Voice agent bootstrap has invalid providers: ${detail}`,
    );
  }

  const livekitVoices = payload.voices.filter((voice) => voice.transport.provider === 'livekit');
  if (livekitVoices.length === 0) {
    throw new PlumbusError(
      ErrorCode.Validation,
      'Voice agent bootstrap requires at least one livekit voice',
    );
  }

  for (const voice of livekitVoices) {
    voiceAgentConfigs.set(
      voice.name,
      buildVoiceAgentRuntimeConfig({
        voice,
        providers: payload.providers,
        createDependencies: payload.createDependencies,
        sessionBudget: payload.sessionBudget,
        registry,
      }),
    );
  }
}

export async function bootstrapVoiceAgentConfigsFromModule(): Promise<void> {
  if (bootstrapInFlight) {
    await bootstrapInFlight;
    return;
  }

  bootstrapInFlight = (async () => {
    const modulePath = process.env[PLUMBUS_VOICE_AGENT_BOOTSTRAP_MODULE_ENV];
    if (!modulePath) {
      throw new PlumbusError(
        ErrorCode.DependencyViolation,
        'Voice agent child process bootstrap module is not configured',
        { env: PLUMBUS_VOICE_AGENT_BOOTSTRAP_MODULE_ENV },
      );
    }

    const mod = (await import(pathToFileURL(modulePath).href)) as Record<string, unknown>;
    const bootstrap = mod.bootstrapVoiceAgentRuntime;
    if (typeof bootstrap !== 'function') {
      throw new PlumbusError(
        ErrorCode.DependencyViolation,
        'Voice agent bootstrap module must export bootstrapVoiceAgentRuntime()',
        { modulePath },
      );
    }

    const payload = (await bootstrap()) as VoiceAgentBootstrapPayload;
    await registerVoiceAgentBootstrapPayload(payload);
  })();

  try {
    await bootstrapInFlight;
  } catch (error) {
    bootstrapInFlight = undefined;
    throw error;
  }
}

async function resolveVoiceAgentConfigForJob(
  agentName: string | undefined,
): Promise<VoiceAgentRuntimeConfig> {
  try {
    return resolveVoiceAgentConfig(agentName);
  } catch (error) {
    if (!(error instanceof PlumbusError) || error.code !== ErrorCode.DependencyViolation) {
      throw error;
    }

    console.info('[voice-agent] bootstrapping runtime config in child process', { agentName });
    await bootstrapVoiceAgentConfigsFromModule();
    return resolveVoiceAgentConfig(agentName);
  }
}

function resolveAgentTrackName(voice: VoiceDefinition): string {
  const configured = voice.transport.options?.agentAudioTrackName;
  return typeof configured === 'string' && configured.length > 0
    ? configured
    : DEFAULT_AGENT_AUDIO_TRACK_NAME;
}

function resolveLiveKitVoice(voices: VoiceDefinition[], agentName?: string): VoiceDefinition {
  const livekitVoices = voices.filter((voice) => voice.transport.provider === 'livekit');
  if (livekitVoices.length === 0) {
    throw new PlumbusError(
      ErrorCode.Validation,
      'startVoiceAgentWorker requires at least one livekit voice',
    );
  }

  const selectedName = agentName ?? livekitVoices[0]?.name;
  if (!selectedName) {
    throw new PlumbusError(
      ErrorCode.Validation,
      'startVoiceAgentWorker could not resolve a livekit voice name',
    );
  }

  const voice = livekitVoices.find((candidate) => candidate.name === selectedName);
  if (!voice) {
    throw new PlumbusError(
      ErrorCode.NotFound,
      `No livekit voice definition found for agent name "${selectedName}"`,
      { agentName: selectedName },
    );
  }

  return voice;
}

function resolveLiveKitHost(url?: string): string {
  if (!url) {
    return 'unknown';
  }
  try {
    const normalized = url.replace(/^wss:/, 'https:').replace(/^ws:/, 'http:');
    return new URL(normalized).host;
  } catch {
    return 'unknown';
  }
}

function normalizeVoiceLanguage(language: string | undefined): string | undefined {
  const normalized = language?.toLowerCase();
  if (!normalized) {
    return undefined;
  }
  if (normalized.startsWith('he')) {
    return 'he';
  }
  if (normalized.startsWith('en')) {
    return 'en';
  }
  return undefined;
}

function applySessionLanguageToVoice(
  voice: VoiceDefinition,
  language: string | undefined,
): VoiceDefinition {
  const normalizedLanguage = normalizeVoiceLanguage(language);
  if (!normalizedLanguage) {
    return voice;
  }

  return {
    ...voice,
    stt: {
      ...voice.stt,
      languages: [normalizedLanguage],
    },
  };
}

async function runVoiceAgentEntry(ctx: JobContext, config: VoiceAgentRuntimeConfig): Promise<void> {
  const { voice, providers, createDependencies, sessionBudget } = config;
  const registry = assertLiveKitTransport(config.registry);

  await ctx.connect(undefined, AutoSubscribe.AUDIO_ONLY);
  const connectedAt = new Date();

  console.info('[voice-agent] job started', {
    voice: voice.name,
    room: ctx.room.name ?? '',
  });

  const participant = await ctx.waitForParticipant();
  const participantIdentity = participant.identity ?? 'voice-user';
  const participantContext = parseLiveKitParticipantContext({
    roomName: ctx.room.name ?? '',
    participantIdentity,
    participantMetadata: participant.metadata,
    participantAttributes: participant.attributes,
  });
  const sessionId = participantContext.sessionId;
  const brainInput = buildBrainInputFromParticipantContext(participantContext);
  const sessionVoice = applySessionLanguageToVoice(voice, participantContext.language);

  console.info('[voice-agent] participant joined', {
    voice: sessionVoice.name,
    room: ctx.room.name ?? '',
    participant: participantIdentity,
    sessionId,
    language: participantContext.language,
  });

  const executionCtx = createExecutionContext(
    createDependencies({
      userId: participantContext.userId,
      tenantId: participantContext.tenantId,
      roles: ['user'],
      scopes: [],
      provider: 'voice',
    }),
  );

  const trackName = resolveAgentTrackName(sessionVoice);
  const ttsSampleRate =
    typeof sessionVoice.tts.options?.sampleRate === 'number'
      ? sessionVoice.tts.options.sampleRate
      : undefined;
  const outputAudioFormat = ttsSampleRate
    ? `pcm16;rate=${ttsSampleRate};channels=1`
    : (sessionVoice.transport.audioFormat ?? 'pcm16-16k');
  const transport = createRoomTransport(
    ctx.room,
    sessionVoice.transport.audioFormat ?? 'pcm16-16k',
    trackName,
    outputAudioFormat,
  );
  const sttProvider = createSTTProvider({ registry, providers, voiceSlice: sessionVoice.stt });
  const ttsProvider = createTTSProvider({ registry, providers, voiceSlice: sessionVoice.tts });
  const budget = createVoiceSessionBudget(sessionBudget);

  const controller = new VoiceSessionController({
    voice: sessionVoice,
    sessionId,
    userId: participantContext.userId,
    ctx: executionCtx,
    sttProvider,
    ttsProvider,
    transportProvider: transport,
    budget,
    brainInput,
    onEvent: async (event) => {
      await transport.sendData?.(event);
    },
  });

  const sessionAbort = new AbortController();
  const trackAborts = new Map<string, AbortController>();

  // The execution context (user/tenant) comes from `participant`, so only that
  // participant may drive the session. Audio or control messages from anyone
  // else in a shared room are dropped (logged once per sender identity).
  const boundIdentity = participant.identity;
  const ignoredSenders = new Set<string>();
  const isBoundSender = (sender: { identity?: string } | undefined, what: string): boolean => {
    if (sender?.identity === boundIdentity) return true;
    const senderIdentity = sender?.identity ?? '';
    const logKey = `${what}:${senderIdentity}`;
    if (!ignoredSenders.has(logKey)) {
      ignoredSenders.add(logKey);
      console.debug(
        `[voice-agent] ignored ${what} from a participant other than the session participant`,
        {
          room: ctx.room.name ?? '',
          participant: participantIdentity,
          sender: senderIdentity,
          sessionId,
        },
      );
    }
    return false;
  };

  const onTrackSubscribed = (
    track: RemoteTrack,
    _publication?: unknown,
    sender?: { identity?: string },
  ) => {
    const isAudio = track.kind === TrackKind.KIND_AUDIO || (track.kind as number | undefined) === 1;
    if (!isAudio) return;
    if (!isBoundSender(sender, 'audio track')) return;
    const trackSid = (track as { sid?: string }).sid;
    const trackAbort = new AbortController();
    if (trackSid) {
      trackAborts.get(trackSid)?.abort();
      trackAborts.set(trackSid, trackAbort);
    }
    const streamSignal =
      typeof AbortSignal.any === 'function'
        ? AbortSignal.any([sessionAbort.signal, trackAbort.signal])
        : trackAbort.signal;
    let loggedFirstAudio = false;
    void forwardRemoteAudio(
      track,
      sessionVoice.transport.audioFormat,
      readNoiseCancellationFromTransportOptions(sessionVoice.transport.options),
      async (audio) => {
        if (!loggedFirstAudio) {
          loggedFirstAudio = true;
          console.info('[voice-agent] first remote audio frame received', {
            voice: sessionVoice.name,
            room: ctx.room.name ?? '',
            participant: participantIdentity,
            sessionId,
            bytes: audio.byteLength,
          });
        }
        await controller.handleAudioChunk(audio, sessionVoice.transport.audioFormat);
      },
      streamSignal,
    )
      .catch(() => {
        // Ignore stream errors after unsubscribe or shutdown
      })
      .finally(() => {
        if (trackSid && trackAborts.get(trackSid) === trackAbort) {
          trackAborts.delete(trackSid);
        }
      });
  };

  const onTrackUnsubscribed = (track: RemoteTrack) => {
    const trackSid = (track as { sid?: string }).sid;
    if (!trackSid) return;
    trackAborts.get(trackSid)?.abort();
    trackAborts.delete(trackSid);
  };

  const onDataReceived = (payload: Uint8Array, sender?: { identity?: string }) => {
    // Packets without a sender come from the LiveKit server API (API-secret holders).
    if (sender && !isBoundSender(sender, 'data packet')) return;
    void (async () => {
      let parsed: unknown;
      try {
        parsed = JSON.parse(
          Buffer.from(payload.buffer, payload.byteOffset, payload.byteLength).toString('utf8'),
        );
      } catch {
        return;
      }
      if (!parsed || typeof parsed !== 'object') return;
      await controller.handleControlMessage(parsed as Record<string, unknown>);
    })().catch(() => {});
  };

  const cleanupSession = async () => {
    sessionAbort.abort();
    for (const ctrl of trackAborts.values()) ctrl.abort();
    trackAborts.clear();
    ctx.room.off?.(RoomEvent.TrackSubscribed, onTrackSubscribed);
    ctx.room.off?.(RoomEvent.TrackUnsubscribed, onTrackUnsubscribed);
    ctx.room.off?.(RoomEvent.DataReceived, onDataReceived);
    activeSessions.delete(controller);
    await controller.dispose().catch(() => {});
  };

  ctx.room.on(RoomEvent.TrackSubscribed, onTrackSubscribed);
  ctx.room.on(RoomEvent.TrackUnsubscribed, onTrackUnsubscribed);
  ctx.room.on(RoomEvent.DataReceived, onDataReceived);

  try {
    await controller.hello();
  } catch (error) {
    await cleanupSession();
    throw error;
  }
  console.info('[voice-agent] session hello sent', {
    voice: sessionVoice.name,
    sessionId,
    room: ctx.room.name ?? '',
  });
  activeSessions.add(controller);

  ctx.addShutdownCallback(async () => {
    try {
      if (participantContext.projectId) {
        await recordLiveKitTransportCost(executionCtx, {
          sessionId,
          connectedAt,
          disconnectedAt: new Date(),
          costContext: {
            projectId: participantContext.projectId,
            relatedEntityType: 'InterviewSession',
            relatedEntityId: sessionId,
          },
        });
      }
    } finally {
      await cleanupSession();
    }
  });
}

async function voiceAgentEntry(ctx: JobContext): Promise<void> {
  const jobRecord = ctx.job as { agentName?: string; agent_name?: string };
  const agentName = jobRecord.agentName ?? jobRecord.agent_name;
  const config = await resolveVoiceAgentConfigForJob(
    typeof agentName === 'string' && agentName.length > 0 ? agentName : undefined,
  );
  await runVoiceAgentEntry(ctx, config);
}

/**
 * Runs in every job process before it is offered a job. With idle processes
 * (`numIdleProcesses`) that happens ahead of time, so a call takes over a
 * process whose voice runtime is already loaded. A failure here is not fatal:
 * the job entry bootstraps again and reports the real error on the call.
 */
export async function prewarmVoiceAgentProcess(): Promise<void> {
  if (!process.env[PLUMBUS_VOICE_AGENT_BOOTSTRAP_MODULE_ENV]) return;
  const startedAt = Date.now();
  try {
    await bootstrapVoiceAgentConfigsFromModule();
    console.info('[voice-agent] prewarmed voice runtime', { ms: Date.now() - startedAt });
  } catch (error) {
    console.warn('[voice-agent] prewarm bootstrap failed; retrying at job start', {
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

const voiceAgentDefinition = defineAgent({
  prewarm: prewarmVoiceAgentProcess,
  entry: voiceAgentEntry,
});

export default voiceAgentDefinition;

export function createVoiceAgentEntry(options: VoiceAgentEntryOptions) {
  const config = buildVoiceAgentRuntimeConfig(options);
  voiceAgentConfigs.set(options.voice.name, config);
  return defineAgent({
    entry: (ctx) => runVoiceAgentEntry(ctx, config),
  });
}

export async function stopActiveVoiceAgentSessions(): Promise<void> {
  const sessions = [...activeSessions];
  activeSessions.clear();
  await Promise.all(sessions.map((session) => session.dispose()));
}

export const PLUMBUS_VOICE_IDLE_PROCESSES_ENV = 'PLUMBUS_VOICE_IDLE_PROCESSES';
export const PLUMBUS_VOICE_PROCESS_INIT_TIMEOUT_MS_ENV = 'PLUMBUS_VOICE_PROCESS_INIT_TIMEOUT_MS';
/** Prewarm now loads the voice runtime, which can outlast LiveKit's 10 s default on a small host. */
const DEFAULT_PROCESS_INIT_TIMEOUT_MS = 30_000;

function readNonNegativeInteger(name: string): number | undefined {
  const raw = process.env[name];
  if (raw === undefined || raw.trim() === '') return undefined;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 0) {
    throw new PlumbusError(ErrorCode.Validation, `${name} must be a non-negative integer`, {
      [name]: raw,
    });
  }
  return value;
}

/**
 * Process-pool settings for the LiveKit worker. Idle processes are started one
 * at a time by the SDK, so a burst of calls no longer starts several runtimes at
 * once; each idle process holds one loaded voice runtime in memory.
 */
export function resolveVoiceAgentProcessPoolOptions(
  options: Pick<StartVoiceAgentWorkerOptions, 'numIdleProcesses' | 'initializeProcessTimeoutMs'>,
): { numIdleProcesses?: number; initializeProcessTimeout: number } {
  const numIdleProcesses =
    options.numIdleProcesses ?? readNonNegativeInteger(PLUMBUS_VOICE_IDLE_PROCESSES_ENV);
  const initializeProcessTimeout =
    options.initializeProcessTimeoutMs ??
    readNonNegativeInteger(PLUMBUS_VOICE_PROCESS_INIT_TIMEOUT_MS_ENV) ??
    DEFAULT_PROCESS_INIT_TIMEOUT_MS;
  return {
    ...(numIdleProcesses !== undefined ? { numIdleProcesses } : {}),
    initializeProcessTimeout,
  };
}

export async function startVoiceAgentWorker(
  options: StartVoiceAgentWorkerOptions,
): Promise<VoiceAgentWorkerHandle> {
  if (options.signal?.aborted) {
    throw new PlumbusError(
      ErrorCode.Validation,
      'Voice agent worker start aborted before initialization',
    );
  }

  const voice = resolveLiveKitVoice(options.voices, options.agentName);
  const registry = resolveAgentProviderRegistry(options.registry);
  const validation = validateVoiceProviders({
    voices: options.voices,
    providers: options.providers,
    registry,
  });
  if (!validation.ok) {
    const detail = validation.issues.map((issue) => issue.message).join('; ');
    throw new PlumbusError(
      ErrorCode.Validation,
      `Voice agent worker cannot start with invalid providers: ${detail}`,
    );
  }

  const bootstrapModule =
    options.bootstrapModule ?? process.env[PLUMBUS_VOICE_AGENT_BOOTSTRAP_MODULE_ENV];
  if (!options.createDependencies && !bootstrapModule) {
    throw new PlumbusError(
      ErrorCode.Validation,
      'A dispatch-only voice worker requires a child bootstrap module',
    );
  }
  if (options.createDependencies) {
    voiceAgentConfigs.set(
      voice.name,
      buildVoiceAgentRuntimeConfig({
        voice,
        providers: options.providers,
        createDependencies: options.createDependencies,
        sessionBudget: options.sessionBudget,
        registry,
      }),
    );
  }
  if (bootstrapModule) {
    process.env[PLUMBUS_VOICE_AGENT_BOOTSTRAP_MODULE_ENV] = bootstrapModule;
  }

  ensureLiveKitAgentLogger();

  const resolvedAgentName = options.agentName ?? voice.name;
  const wsURL = options.wsURL ?? process.env.LIVEKIT_URL;
  console.info('[voice-agent] worker started', {
    agentName: resolvedAgentName,
    livekitHost: resolveLiveKitHost(wsURL),
  });

  const server = new AgentServer(
    new ServerOptions({
      agent: fileURLToPath(import.meta.url),
      agentName: resolvedAgentName,
      wsURL,
      apiKey: options.apiKey ?? process.env.LIVEKIT_API_KEY,
      apiSecret: options.apiSecret ?? process.env.LIVEKIT_API_SECRET,
      requestFunc: async (job) => {
        await job.accept();
      },
      ...resolveVoiceAgentProcessPoolOptions(options),
    }),
  );

  const runPromise = server.run();

  const onSignalAbort = () => {
    void server.close();
  };
  if (options.signal) {
    options.signal.addEventListener('abort', onSignalAbort, { once: true });
  }

  void runPromise.catch(() => {
    // Startup failures are surfaced when callers invoke stop().
  });

  return {
    started: true,
    async stop() {
      options.signal?.removeEventListener('abort', onSignalAbort);
      await stopActiveVoiceAgentSessions();
      await server.close();
      voiceAgentConfigs.delete(voice.name);
    },
  };
}

export function createRoomTransport(
  room: Room,
  audioFormat: string,
  trackName: string,
  outputAudioFormat: string = audioFormat,
): TransportProvider {
  let audioSource: AudioSource | undefined;
  let localTrack: LocalAudioTrack | undefined;
  let loggedFirstDataEvent = false;
  const sendEvent = createVoiceEventSender(() => room.localParticipant);
  let loggedFirstAudioPublish = false;
  let outputGeneration = 0;

  const outputFormat = parsePcmFormat(outputAudioFormat);

  const ensurePublished = async () => {
    if (localTrack) return;
    audioSource = new AudioSource(outputFormat.sampleRate, outputFormat.channels);
    localTrack = LocalAudioTrack.createAudioTrack(trackName, audioSource);
    const publishOptions = new TrackPublishOptions() as TrackPublishOptions & { name?: string };
    publishOptions.name = trackName;
    await room.localParticipant?.publishTrack(localTrack, publishOptions);
    console.info('[voice-agent] audio track published', {
      trackName,
      sampleRate: outputFormat.sampleRate,
      channels: outputFormat.channels,
    });
  };

  const publisher = createPcmAudioPublisher(outputFormat, async (frame) => {
    const currentGeneration = outputGeneration;
    await ensurePublished();
    if (currentGeneration !== outputGeneration) return;
    if (audioSource) await audioSource.captureFrame(frame);
  });

  const resetAudioOutput = () => {
    outputGeneration += 1;
    publisher.reset();
    const source = audioSource as (AudioSource & { clearQueue?: () => void }) | undefined;
    source?.clearQueue?.();
  };

  return {
    async mintSession(args): Promise<TransportProviderSession> {
      return {
        sessionId: `livekit:${args.voiceName}:${args.userId ?? 'anonymous'}:${randomUUID()}`,
        transport: 'livekit',
      };
    },
    async publishAudio(audio) {
      await publisher.publish(audio);
      if (!loggedFirstAudioPublish) {
        loggedFirstAudioPublish = true;
        console.info('[voice-agent] first agent audio block published', {
          trackName,
          bytes: audio.byteLength,
          samplesPerChannel: Math.max(1, audio.byteLength / (2 * outputFormat.channels)),
        });
      }
    },
    resetAudioOutput,
    async sendData(payload) {
      const payloadType =
        typeof payload === 'object' && payload !== null
          ? (payload as { type?: unknown }).type
          : undefined;
      if (!room.localParticipant) {
        console.warn('[voice-agent] data event dropped before local participant was ready', {
          type: payloadType,
        });
        return;
      }
      await sendEvent(payload);
      if (!loggedFirstDataEvent) {
        loggedFirstDataEvent = true;
        console.info('[voice-agent] first data event published', {
          type: payloadType,
        });
      }
    },
    async disconnect() {
      resetAudioOutput();
      if (localTrack) await localTrack.close();
      if (audioSource) await audioSource.close();
      localTrack = undefined;
      audioSource = undefined;
    },
  };
}

async function forwardRemoteAudio(
  track: RemoteTrack,
  audioFormat: string | undefined,
  noiseCancellation: ReturnType<typeof readNoiseCancellationFromTransportOptions>,
  onAudio: (audio: Uint8Array) => Promise<void> | void,
  signal?: AbortSignal,
): Promise<void> {
  const format = parsePcmFormat(audioFormat);
  const stream = createInboundAudioStream(track, format, noiseCancellation);
  await consumeAudioStream(
    stream,
    async (frame) => {
      await onAudio(
        new Uint8Array(frame.data.buffer, frame.data.byteOffset, frame.data.byteLength),
      );
    },
    signal,
  );
}

export function parsePcmFormat(audioFormat: string | undefined): {
  sampleRate: number;
  channels: number;
} {
  const normalized = (audioFormat ?? 'pcm16;rate=16000;channels=1').toLowerCase();
  // Short-form specs like `pcm16-16k` / `pcm16-24k` / `pcm16-48k` — the same
  // shapes `parseAudioFormatSpec` in @plumbus/voice normalizes. The previous
  // regex-only parser silently fell back to 16 kHz for these, which happened
  // to be correct only for `pcm16-16k`.
  const shortForm = normalized.match(/^pcm16-(\d+)k$/);
  if (shortForm?.[1]) {
    return { sampleRate: Number(shortForm[1]) * 1000, channels: 1 };
  }
  const rateMatch = normalized.match(/rate=(\d+)/);
  const channelsMatch = normalized.match(/channels=(\d+)/);
  return {
    sampleRate: Number(rateMatch?.[1] ?? 16000),
    channels: Number(channelsMatch?.[1] ?? 1),
  };
}
