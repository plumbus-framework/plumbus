import { createPcmAudioPublisher } from '../audio-output/index.js';
import { randomUUID } from 'node:crypto';
import {
  AudioSource,
  LocalAudioTrack,
  type RemoteTrack,
  Room,
  RoomEvent,
  TrackKind,
  TrackPublishOptions,
} from '@livekit/rtc-node';
import { ErrorCode, PlumbusError } from '@plumbus/core/errors';
import {
  readNoiseCancellationFromTransportOptions,
  type TransportProviderRegistration,
  type TransportProviderSession,
  type VoiceProviderCredentials,
  type VoiceTransportConfig,
} from '@plumbus/voice/provider-kit';
import { LIVEKIT_TRANSPORT_DESCRIPTOR } from '../descriptor.js';
import { createVoiceEventSender } from '../event-data/index.js';
import { createInboundAudioStream } from '../noise-cancellation/create-inbound-audio-stream.js';
import { LIVEKIT_VOICE_PRICING } from '../pricing.js';
import { consumeAudioStream } from '../runtime/consume-audio-stream.js';
import type {
  ConnectLiveKitWorkerArgs,
  LiveKitSessionMetadata,
  LiveKitTransportProvider as LiveKitTransportProviderContract,
  LiveKitWorkerConnection,
  MintLiveKitParticipantTokenArgs,
} from '../types.js';

export type {
  ConnectLiveKitWorkerArgs,
  LiveKitSessionMetadata,
  LiveKitWorkerConnection,
  MintLiveKitParticipantTokenArgs,
} from '../types.js';
export { LIVEKIT_TRANSPORT_DESCRIPTOR };

const DEFAULT_AUDIO_FORMAT = 'pcm16;rate=16000;channels=1';
const DEFAULT_DATA_TOPIC = 'voice.events';
const DEFAULT_SESSION_TTL_SECONDS = 3600;
const MAX_SESSION_TTL_SECONDS = 7200;
const DEFAULT_AGENT_AUDIO_TRACK_NAME = 'agent-voice';
const DEFAULT_ROOM_USER = 'voiceUser';

async function closeConnection(connection: {
  room: Room;
  audioSource?: AudioSource;
  localTrack?: LocalAudioTrack;
}): Promise<void> {
  const results = await Promise.allSettled([
    Promise.resolve().then(() => connection.localTrack?.close()),
    Promise.resolve().then(() => connection.audioSource?.close()),
    Promise.resolve().then(() => connection.room.disconnect()),
  ]);
  const failure = results.find((result) => result.status === 'rejected');
  if (failure?.status === 'rejected') throw failure.reason;
}

export interface MintLiveKitSessionArgs {
  tenantId?: string;
  voiceName: string;
  userId?: string;
  sessionId?: string;
  roomName?: string;
  metadata?: Record<string, unknown>;
  attributes?: Record<string, string>;
  tokenTtlSeconds?: number;
  identity?: string;
}

export type LiveKitRoomResolver = (args: {
  tenantId?: string;
  voiceName: string;
  userId?: string;
  sessionId: string;
}) => string;

export async function mintLiveKitParticipantToken(
  args: MintLiveKitParticipantTokenArgs,
): Promise<string> {
  const { AccessToken, RoomAgentDispatch, RoomConfiguration } = await import('livekit-server-sdk');
  const accessToken = new AccessToken(args.apiKey, args.apiSecret, {
    identity: args.identity,
    name: args.participantName ?? args.identity,
    ttl: clampTokenTtlSeconds(args.ttlSeconds ?? DEFAULT_SESSION_TTL_SECONDS),
    metadata: args.metadata,
    attributes: sanitizeAttributes(args.attributes),
  });
  accessToken.addGrant({
    room: args.room,
    roomJoin: true,
    canPublish: true,
    canSubscribe: true,
    canPublishData: true,
  });
  if (args.agentName) {
    accessToken.roomConfig = new RoomConfiguration({
      agents: [
        new RoomAgentDispatch({
          agentName: args.agentName,
          metadata: args.agentMetadata ?? args.metadata ?? '',
        }),
      ],
    });
  }
  return accessToken.toJwt();
}

export class LiveKitTransportProvider implements LiveKitTransportProviderContract {
  private disconnectPromise?: Promise<void>;
  private pcmPublisher?: ReturnType<typeof createPcmAudioPublisher>;
  private pcmConnection?: object;
  private activeConnection?: {
    room: Room;
    audioSource: AudioSource;
    outputAudioFormat: string;
    localTrack: LocalAudioTrack;
    dataTopic: string;
    onAudio?: (audio: Uint8Array) => Promise<void> | void;
    sendEvent?: (payload: unknown) => Promise<void>;
  };

  constructor(
    private readonly credentials: VoiceProviderCredentials,
    private readonly voiceSlice: VoiceTransportConfig,
  ) {}

  async mintSession(args: MintLiveKitSessionArgs): Promise<TransportProviderSession> {
    const sessionId =
      args.sessionId ?? `livekit:${args.voiceName}:${args.userId ?? 'anonymous'}:${randomUUID()}`;
    const serializedMetadata = serializeMetadata(args.metadata);
    // Match the worker's metadata-first lookup without shadowing app mappings.
    const attributes = sanitizeAttributes(args.attributes) ?? {};
    const defaults = { sessionId, userId: args.userId, tenantId: args.tenantId };
    for (const [key, value] of Object.entries(defaults)) {
      const mapped = args.metadata?.[key];
      if (value && !attributes[key] && !(typeof mapped === 'string' && mapped.length > 0)) {
        attributes[key] = value;
      }
    }
    const metadata = await this.createSessionMetadata(args.voiceName, args.userId, {
      room: args.roomName,
      tenantId: args.tenantId,
      identity: args.identity,
      ttlSeconds: args.tokenTtlSeconds,
      metadata: serializedMetadata,
      attributes,
      sessionId,
      agentName: args.voiceName,
      agentMetadata: serializedMetadata,
    });
    return {
      sessionId,
      transport: 'livekit',
      metadata: metadata as unknown as Record<string, unknown>,
    };
  }

  async connectWorker(args: ConnectLiveKitWorkerArgs): Promise<LiveKitWorkerConnection> {
    if (args.signal?.aborted) {
      throw new PlumbusError(
        ErrorCode.Cancelled,
        'LiveKit worker connection aborted before connect',
      );
    }

    const metadata = await this.createSessionMetadata(args.voiceName, args.identity, {
      room: args.room,
      identity: args.identity,
      audioTrackName: args.agentAudioTrackName ?? args.audioTrackName,
      ttlSeconds: resolveWorkerTokenTtlSeconds(this.voiceSlice.options),
      token: args.token,
      participantName: args.participantName,
      metadata: args.metadata,
      attributes: args.attributes,
    });

    const outputAudioFormat = args.outputAudioFormat ?? metadata.audioFormat;
    const room = new Room();
    let audioSource: AudioSource | undefined;
    let localTrack: LocalAudioTrack | undefined;
    try {
      await room.connect(metadata.url, metadata.token);
      audioSource = createAudioSource(outputAudioFormat);
      localTrack = LocalAudioTrack.createAudioTrack(metadata.audioTrackName, audioSource);
      const publishOptions = new TrackPublishOptions();
      await room.localParticipant?.publishTrack(localTrack, publishOptions);
    } catch (error) {
      await closeConnection({ room, audioSource, localTrack }).catch(() => {});
      throw error;
    }

    const activeConnection = {
      room,
      audioSource,
      outputAudioFormat,
      localTrack,
      dataTopic: args.dataTopic ?? DEFAULT_DATA_TOPIC,
      onAudio: args.onAudio,
    };
    this.disconnectPromise = undefined;
    this.activeConnection = activeConnection;

    const connectionAbort = new AbortController();
    let abortCleanup: (() => void) | undefined;
    if (args.signal) {
      const onSignalAbort = () => {
        void this.disconnect();
      };
      args.signal.addEventListener('abort', onSignalAbort, { once: true });
      abortCleanup = () => args.signal?.removeEventListener('abort', onSignalAbort);
    }

    const trackAbortBySid = new Map<string, AbortController>();
    const activeConnectionWithLifecycle = activeConnection as typeof activeConnection & {
      cleanup?: () => void;
    };
    activeConnectionWithLifecycle.cleanup = () => {
      abortCleanup?.();
      connectionAbort.abort();
      for (const ctrl of trackAbortBySid.values()) ctrl.abort();
      trackAbortBySid.clear();
    };

    room.on(RoomEvent.TrackSubscribed, (track: RemoteTrack) => {
      if (this.activeConnection !== activeConnection) return;
      const isAudio =
        track.kind === TrackKind.KIND_AUDIO || (track.kind as number | undefined) === 1;
      if (!isAudio || !activeConnection.onAudio) return;
      const trackSid = (track as { sid?: string }).sid;
      const trackAbort = new AbortController();
      if (trackSid) {
        trackAbortBySid.get(trackSid)?.abort();
        trackAbortBySid.set(trackSid, trackAbort);
      }
      const combined =
        typeof AbortSignal.any === 'function'
          ? AbortSignal.any([connectionAbort.signal, trackAbort.signal])
          : trackAbort.signal;
      void this.forwardRemoteAudio(track, activeConnection.onAudio, combined)
        .catch(() => {
          // Audio stream errors are non-fatal after disconnect/unsubscribe
        })
        .finally(() => {
          if (trackSid && trackAbortBySid.get(trackSid) === trackAbort) {
            trackAbortBySid.delete(trackSid);
          }
        });
    });

    room.on(RoomEvent.TrackUnsubscribed, (track: RemoteTrack) => {
      const trackSid = (track as { sid?: string }).sid;
      if (!trackSid) return;
      trackAbortBySid.get(trackSid)?.abort();
      trackAbortBySid.delete(trackSid);
    });

    room.on(RoomEvent.DataReceived, (payload) => {
      if (!args.onData) return;
      void Promise.resolve(args.onData(parseLiveKitDataPayload(payload))).catch(() => {});
    });

    return {
      room,
      disconnect: async () => {
        await this.disconnect();
      },
    };
  }

  async publishAudio(audio: Uint8Array): Promise<void> {
    const connection = this.activeConnection;
    if (!connection) return;

    if (this.pcmConnection !== connection) {
      this.pcmPublisher?.reset();
      this.pcmConnection = connection;
      this.pcmPublisher = createPcmAudioPublisher(
        parsePcmFormat(connection.outputAudioFormat ?? this.voiceSlice.audioFormat),
        (frame) => connection.audioSource.captureFrame(frame),
      );
    }
    await this.pcmPublisher?.publish(audio);
  }

  resetAudioOutput(): void {
    this.pcmPublisher?.reset();
    const audioSource = this.activeConnection?.audioSource as
      | { clearQueue?: () => void }
      | undefined;
    audioSource?.clearQueue?.();
  }

  subscribeRemote(onAudio: (audio: Uint8Array) => Promise<void> | void): void {
    if (this.activeConnection) {
      this.activeConnection.onAudio = onAudio;
    }
  }

  async sendData(payload: unknown): Promise<void> {
    const connection = this.activeConnection;
    if (!connection?.room.localParticipant) return;

    connection.sendEvent ??= createVoiceEventSender(
      () => (this.activeConnection === connection ? connection.room.localParticipant : undefined),
      connection.dataTopic,
    );
    await connection.sendEvent(payload);
  }

  disconnect(): Promise<void> {
    this.pcmPublisher?.reset();
    this.pcmPublisher = undefined;
    this.pcmConnection = undefined;
    if (this.disconnectPromise) return this.disconnectPromise;
    const connection = this.activeConnection as
      | (NonNullable<typeof this.activeConnection> & { cleanup?: () => void })
      | undefined;
    this.activeConnection = undefined;

    if (!connection) return Promise.resolve();
    connection.cleanup?.();
    this.disconnectPromise = closeConnection(connection);
    return this.disconnectPromise;
  }

  private async createSessionMetadata(
    voiceName: string,
    userId?: string,
    overrides: {
      room?: string;
      identity?: string;
      token?: string;
      ttlSeconds?: number;
      tenantId?: string;
      participantName?: string;
      metadata?: string;
      attributes?: Record<string, string>;
      audioTrackName?: string;
      sessionId?: string;
      agentName?: string;
      agentMetadata?: string;
    } = {},
  ): Promise<LiveKitSessionMetadata> {
    const url = requireString(this.credentials.url, 'LiveKit url');
    const apiKey = requireString(this.credentials.apiKey, 'LiveKit apiKey');
    const apiSecret = requireString(this.credentials.apiSecret, 'LiveKit apiSecret');
    const sessionId =
      overrides.sessionId ?? `livekit:${voiceName}:${userId ?? 'anonymous'}:${randomUUID()}`;
    const room =
      overrides.room ??
      resolveRoomName(this.voiceSlice, voiceName, userId, sessionId, overrides.tenantId);
    const identity = overrides.identity ?? resolveIdentity(voiceName, userId);
    const audioFormat = normalizeAudioFormat(this.voiceSlice.audioFormat);
    const audioTrackName =
      overrides.audioTrackName ?? resolveAgentAudioTrackName(this.voiceSlice, voiceName, identity);

    let token = overrides.token;
    if (!token) {
      token = await mintLiveKitParticipantToken({
        apiKey,
        apiSecret,
        room,
        identity,
        participantName: overrides.participantName ?? identity,
        ttlSeconds: overrides.ttlSeconds ?? resolveLiveKitTokenTtlSeconds(this.voiceSlice.options),
        metadata: overrides.metadata,
        attributes: sanitizeAttributes(overrides.attributes),
        agentName: overrides.agentName,
        agentMetadata: overrides.agentMetadata ?? overrides.metadata,
      });
    }

    return {
      url,
      room,
      token,
      identity,
      audioFormat,
      audioTrackName,
      mode: this.voiceSlice.mode ?? 'pushToTalk',
    };
  }

  private async forwardRemoteAudio(
    track: RemoteTrack,
    onAudio: (audio: Uint8Array) => Promise<void> | void,
    signal?: AbortSignal,
  ): Promise<void> {
    const format = parsePcmFormat(this.voiceSlice.audioFormat);
    const noiseCancellation = readNoiseCancellationFromTransportOptions(this.voiceSlice.options);
    const stream = createInboundAudioStream(track, format, noiseCancellation);
    await consumeAudioStream(
      stream,
      async (frame) => {
        await onAudio(int16ToBytes(frame.data));
      },
      signal,
    );
  }
}

export const LIVEKIT_TRANSPORT_REGISTRATION: TransportProviderRegistration = {
  descriptor: LIVEKIT_TRANSPORT_DESCRIPTOR,
  pricing: LIVEKIT_VOICE_PRICING,
  create(credentials, voiceSlice) {
    return new LiveKitTransportProvider(credentials, voiceSlice);
  },
  toClientSessionPayload(session) {
    const metadata = session.metadata ?? {};
    const audioTrackName =
      typeof metadata.audioTrackName === 'string' ? metadata.audioTrackName : undefined;
    return {
      transport: 'livekit',
      url: metadata.url,
      token: metadata.token,
      room: metadata.room,
      identity: metadata.identity,
      audioTrackName,
      agentAudioTrackName: audioTrackName,
      audioFormat: metadata.audioFormat,
      mode: metadata.mode,
      sessionId: session.sessionId,
    };
  },
};

function createAudioSource(audioFormat: string): AudioSource {
  const format = parsePcmFormat(audioFormat);
  return new AudioSource(format.sampleRate, format.channels);
}

function parsePcmFormat(audioFormat: string | undefined): {
  sampleRate: number;
  channels: number;
  frameSizeMs: number;
} {
  const normalized = normalizeAudioFormat(audioFormat);
  const rateMatch = normalized.match(/rate=(\d+)/);
  const channelsMatch = normalized.match(/channels=(\d+)/);
  const frameSizeMatch = normalized.match(/frame=(\d+)/);
  return {
    sampleRate: Number(rateMatch?.[1] ?? 16000),
    channels: Number(channelsMatch?.[1] ?? 1),
    frameSizeMs: Number(frameSizeMatch?.[1] ?? 20),
  };
}

function normalizeAudioFormat(audioFormat: string | undefined): string {
  if (!audioFormat) return DEFAULT_AUDIO_FORMAT;
  if (audioFormat.includes('rate=')) return audioFormat;

  const short = audioFormat.toLowerCase();
  if (short === 'pcm16-16k') {
    return DEFAULT_AUDIO_FORMAT;
  }
  if (short === 'pcm16-24k') {
    return 'pcm16;rate=24000;channels=1';
  }
  return audioFormat;
}

function resolveRoomName(
  voiceSlice: VoiceTransportConfig,
  voiceName: string,
  userId: string | undefined,
  sessionId: string,
  tenantId?: string,
): string {
  const resolver = voiceSlice.options?.roomResolver;
  if (typeof resolver === 'function') {
    return (resolver as LiveKitRoomResolver)({
      voiceName,
      userId: userId ?? DEFAULT_ROOM_USER,
      tenantId,
      sessionId,
    });
  }

  const configuredRoom = voiceSlice.options?.room;
  if (typeof configuredRoom === 'string' && configuredRoom.length > 0) {
    return configuredRoom;
  }
  return tenantId
    ? `${encodeURIComponent(tenantId)}:${encodeURIComponent(voiceName)}:${encodeURIComponent(userId ?? DEFAULT_ROOM_USER)}`
    : `${voiceName}-${userId ?? DEFAULT_ROOM_USER}`;
}

function resolveIdentity(voiceName: string, userId?: string): string {
  return `${voiceName}:${userId ?? `anonymous:${randomUUID()}`}`;
}

function resolveAgentAudioTrackName(
  voiceSlice: VoiceTransportConfig,
  _voiceName: string,
  _identity: string,
): string {
  const configured = voiceSlice.options?.agentAudioTrackName;
  if (typeof configured === 'string' && configured.length > 0) {
    return configured;
  }
  return DEFAULT_AGENT_AUDIO_TRACK_NAME;
}

function resolveLiveKitTokenTtlSeconds(options: Record<string, unknown> | undefined): number {
  const value = options?.tokenTtlSeconds;
  return typeof value === 'number' && value > 0
    ? clampTokenTtlSeconds(value)
    : DEFAULT_SESSION_TTL_SECONDS;
}

function resolveWorkerTokenTtlSeconds(options: Record<string, unknown> | undefined): number {
  const value = options?.workerTokenTtlSeconds;
  return typeof value === 'number' && value > 0
    ? clampTokenTtlSeconds(value)
    : DEFAULT_SESSION_TTL_SECONDS;
}

function clampTokenTtlSeconds(value: number): number {
  return Math.min(Math.max(1, value), MAX_SESSION_TTL_SECONDS);
}

function requireString(value: string | undefined, label: string): string {
  if (!value) {
    throw new PlumbusError(ErrorCode.Validation, `${label} is required`);
  }
  return value;
}

function sanitizeAttributes(
  attributes: Record<string, string> | undefined,
): Record<string, string> | undefined {
  if (!attributes) return undefined;
  return Object.fromEntries(
    Object.entries(attributes).filter(
      (entry): entry is [string, string] =>
        typeof entry[0] === 'string' && typeof entry[1] === 'string',
    ),
  );
}

function serializeMetadata(metadata: Record<string, unknown> | undefined): string | undefined {
  if (!metadata) return undefined;
  return JSON.stringify(metadata);
}

function int16ToBytes(frame: Int16Array): Uint8Array {
  return new Uint8Array(frame.buffer.slice(frame.byteOffset, frame.byteOffset + frame.byteLength));
}

function parseLiveKitDataPayload(payload: Uint8Array): unknown {
  try {
    return JSON.parse(
      Buffer.from(payload.buffer, payload.byteOffset, payload.byteLength).toString('utf-8'),
    ) as unknown;
  } catch {
    return { type: 'error', code: 'voice.invalid_message', message: 'Expected JSON control frame' };
  }
}
