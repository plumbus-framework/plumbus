import { randomUUID } from 'node:crypto';
import type { VoiceTransportConfig } from '../../types/voice.js';
import type { TransportProviderCapabilities } from '../base/capabilities.js';
import type { TransportProviderRegistration } from '../base/provider-registration.js';
import type { TransportProvider, TransportProviderSession } from '../base/transport-provider.js';

export const MAX_WEBSOCKET_MESSAGE_BYTES = 64 * 1024;
const MAX_CONTROL_BYTES = 16 * 1024;
const MAX_PENDING_BYTES = 256 * 1024;
/**
 * Outbound audio is dropped when `bufferedAmount + frame` would exceed this
 * while something is already buffered. A frame sent on an empty buffer always
 * goes out, whatever its size (as in 0.6.3).
 */
export const MAX_OUTBOUND_BUFFER_BYTES = 8 * 1024 * 1024;
/**
 * Extra room above the audio bound for JSON data messages, so audio
 * backpressure never starves transcripts and turn events.
 */
export const OUTBOUND_DATA_HEADROOM_BYTES = 1024 * 1024;
/** Close code when the client stops reading and even data messages no longer fit. */
export const WS_CLOSE_CLIENT_NOT_READING = 1013;
/**
 * For a socket that does not report `bufferedAmount`, the transport estimates
 * the outbound buffer itself. Bytes count as outstanding from `send` until
 * they drain at this rate. A socket whose `send` declares a third (callback)
 * parameter is passed an acknowledgement callback, and once it has
 * acknowledged a send, only acknowledgements free space. Every other socket is
 * called exactly as before (`send(audio, { binary: true })`, `send(text)`).
 * 1 MiB/s is far above real-time speech (48 kHz 16-bit stereo PCM is 192 KB/s).
 */
export const UNTRACKED_SOCKET_DRAIN_BYTES_PER_SECOND = 1024 * 1024;
const WS_READY_STATE_OPEN = 1;

const DEFAULT_AUDIO_FORMAT = 'pcm16;rate=16000;channels=1';

export interface WebSocketTransportSessionMetadata {
  path: string;
  mode: string;
  audioFormat: string;
  events: 'same-socket';
}

export interface AttachWebSocketTransportArgs {
  socket: {
    readonly readyState?: number;
    readonly bufferedAmount?: number;
    on(event: 'message', listener: (raw: Buffer | string, isBinary: boolean) => void): void;
    on(event: 'close', listener: () => void): void;
    send(
      payload: string | Uint8Array,
      options?: { binary?: boolean },
      callback?: (error?: Error) => void,
    ): void;
    close(code?: number, reason?: string): void;
  };
  onAudio?: (audio: Uint8Array) => Promise<void> | void;
  onControl?: (payload: Record<string, unknown>) => Promise<void> | void;
  onClose?: () => Promise<void> | void;
}

export const WEBSOCKET_TRANSPORT_DESCRIPTOR: TransportProviderCapabilities = {
  id: 'websocket',
  kind: 'transport',
  displayName: 'WebSocket',
  credentialSchema: [],
  hosting: 'self-hosted',
  realtime: true,
  modes: ['pushToTalk', 'continuous'],
};

/** Outbound messages the transport refused to buffer. */
export interface WebSocketOutboundDrops {
  audioFrames: number;
  audioBytes: number;
  dataMessages: number;
}

export class WebSocketTransportProvider implements TransportProvider {
  readonly capabilities = WEBSOCKET_TRANSPORT_DESCRIPTOR;
  private activeSocket?: AttachWebSocketTransportArgs['socket'];
  private readonly drops: WebSocketOutboundDrops = {
    audioFrames: 0,
    audioBytes: 0,
    dataMessages: 0,
  };
  private warnedBackpressure = false;
  /** Self-tracked outbound bytes for sockets without `bufferedAmount`. */
  private untracked = { outstanding: 0, drainedAt: 0, acknowledged: false };

  /** Counts of outbound audio frames and data messages dropped (cumulative). */
  get outboundDrops(): Readonly<WebSocketOutboundDrops> {
    return { ...this.drops };
  }

  constructor(private readonly voiceSlice: VoiceTransportConfig) {}

  async mintSession(args: {
    voiceName: string;
    userId?: string;
    tenantId?: string;
  }): Promise<TransportProviderSession> {
    return {
      sessionId: `websocket:${args.voiceName}:${args.userId ?? 'anonymous'}:${randomUUID()}`,
      transport: 'websocket',
      metadata: {
        mode: this.voiceSlice.mode ?? 'pushToTalk',
        audioFormat: normalizeAudioFormat(this.voiceSlice.audioFormat),
        path: resolveWebSocketPath(this.voiceSlice),
        events: 'same-socket',
      } satisfies WebSocketTransportSessionMetadata,
    };
  }

  attachSocket(args: AttachWebSocketTransportArgs): void {
    this.activeSocket = args.socket;
    this.warnedBackpressure = false;
    this.untracked = { outstanding: 0, drainedAt: Date.now(), acknowledged: false };
    let pendingBytes = 0;
    let closed = false;
    let pending = Promise.resolve();
    args.socket.on('message', (raw, isBinary) => {
      const bytes = typeof raw === 'string' ? Buffer.byteLength(raw, 'utf8') : raw.byteLength;
      if (closed) return;
      if (
        bytes > (isBinary ? MAX_WEBSOCKET_MESSAGE_BYTES : MAX_CONTROL_BYTES) ||
        pendingBytes + bytes > MAX_PENDING_BYTES
      ) {
        closed = true;
        args.socket.close(1009, 'Voice frame or pending input exceeds limit');
        return;
      }
      pendingBytes += bytes;
      pending = pending
        .then(async () => {
          if (closed) return;
          if (isBinary) {
            const chunk =
              typeof raw === 'string'
                ? Uint8Array.from(raw, (char) => char.charCodeAt(0) & 0xff)
                : new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength);
            await args.onAudio?.(chunk);
            return;
          }
          const payload = decodeControlFrame(raw);
          if ('error' in payload) {
            this.sendData({ type: 'error', code: 'voice.invalid_message', message: payload.error });
            return;
          }
          await args.onControl?.(payload.value);
        })
        .catch(() => {
          closed = true;
          args.socket.close(1011, 'Voice input processing failed');
        })
        .finally(() => {
          pendingBytes -= bytes;
        });
    });

    (args.socket as unknown as { on(event: 'error', listener: (error: Error) => void): void }).on(
      'error',
      () => {
        closed = true;
        this.activeSocket = undefined;
        void args.onClose?.();
      },
    );

    args.socket.on('close', () => {
      closed = true;
      this.activeSocket = undefined;
      void args.onClose?.();
    });
  }

  /**
   * Send one TTS frame. Lossy by design: while bytes are already buffered, a
   * frame is dropped (and counted) when `bufferedAmount + frame.byteLength`
   * would exceed 8 MiB; reaching exactly 8 MiB is allowed. A frame sent on an
   * empty buffer always goes out.
   */
  publishAudio(audio: Uint8Array): void {
    const socket = this.activeSocket;
    if (!socket) return;
    if (socket.readyState !== undefined && socket.readyState !== WS_READY_STATE_OPEN) return;
    const buffered = this.bufferedBytes(socket);
    if (buffered > 0 && buffered + audio.byteLength > MAX_OUTBOUND_BUFFER_BYTES) {
      this.drops.audioFrames++;
      this.drops.audioBytes += audio.byteLength;
      if (!this.warnedBackpressure) {
        this.warnedBackpressure = true;
        console.warn(
          `[plumbus:voice] websocket client is not keeping up: dropping audio frames while ${buffered} bytes are buffered (bound ${MAX_OUTBOUND_BUFFER_BYTES})`,
        );
      }
      return;
    }
    this.send(socket, audio, audio.byteLength, { binary: true });
  }

  /**
   * Send one JSON data message. Data is not lossy and has no per-message size
   * cap. When the client has stopped reading, so that bytes are still buffered
   * and the message would push the buffer past the 1 MiB headroom above the
   * audio bound, the socket is closed with 1013 instead of buffering without
   * bound.
   */
  sendData(payload: unknown): void {
    const socket = this.activeSocket;
    if (!socket) return;
    if (socket.readyState !== undefined && socket.readyState !== WS_READY_STATE_OPEN) return;
    const text = JSON.stringify(payload);
    const bytes = Buffer.byteLength(text, 'utf8');
    const buffered = this.bufferedBytes(socket);
    if (
      buffered > 0 &&
      buffered + bytes > MAX_OUTBOUND_BUFFER_BYTES + OUTBOUND_DATA_HEADROOM_BYTES
    ) {
      this.drops.dataMessages++;
      console.warn(
        `[plumbus:voice] websocket client stopped reading (${buffered} bytes buffered); closing the socket with ${WS_CLOSE_CLIENT_NOT_READING}`,
      );
      this.activeSocket = undefined;
      socket.close(WS_CLOSE_CLIENT_NOT_READING, 'Voice client is not reading');
      return;
    }
    this.send(socket, text, bytes);
  }

  /**
   * Bytes waiting to reach the client: the socket's own `bufferedAmount` when
   * it reports one, otherwise the transport's estimate (see
   * {@link UNTRACKED_SOCKET_DRAIN_BYTES_PER_SECOND}).
   */
  private bufferedBytes(socket: AttachWebSocketTransportArgs['socket']): number {
    if (socket.bufferedAmount !== undefined) return socket.bufferedAmount;
    const ledger = this.untracked;
    const now = Date.now();
    if (!ledger.acknowledged) {
      const elapsedMs = Math.max(0, now - ledger.drainedAt);
      const drained = (elapsedMs / 1000) * UNTRACKED_SOCKET_DRAIN_BYTES_PER_SECOND;
      ledger.outstanding = Math.max(0, ledger.outstanding - drained);
    }
    ledger.drainedAt = now;
    return ledger.outstanding;
  }

  private send(
    socket: AttachWebSocketTransportArgs['socket'],
    payload: string | Uint8Array,
    bytes: number,
    options?: { binary?: boolean },
  ): void {
    if (socket.bufferedAmount !== undefined || !declaresSendCallback(socket)) {
      // Call shape identical to 0.6.3, so custom sockets and test fakes see no change.
      if (socket.bufferedAmount === undefined) this.untracked.outstanding += bytes;
      if (options) socket.send(payload, options);
      else socket.send(payload);
      return;
    }
    const ledger = this.untracked;
    ledger.outstanding += bytes;
    let settled = false;
    socket.send(payload, options ?? {}, () => {
      // A callback from a socket that was since replaced must not touch the new ledger.
      if (settled || this.untracked !== ledger) return;
      settled = true;
      ledger.acknowledged = true;
      ledger.outstanding = Math.max(0, ledger.outstanding - bytes);
    });
  }

  disconnect(): void {
    this.activeSocket?.close();
    this.activeSocket = undefined;
  }
}

/**
 * True when the socket's `send` declares a third parameter, i.e. it accepts a
 * completion callback the way `ws` does. Sockets that do not are never passed
 * one, so their observed call signature is unchanged.
 */
function declaresSendCallback(socket: AttachWebSocketTransportArgs['socket']): boolean {
  return typeof socket.send === 'function' && socket.send.length >= 3;
}

export const WEBSOCKET_TRANSPORT_REGISTRATION: TransportProviderRegistration = {
  descriptor: WEBSOCKET_TRANSPORT_DESCRIPTOR,
  create(_credentials, voiceSlice) {
    return new WebSocketTransportProvider(voiceSlice);
  },
};

function resolveWebSocketPath(voiceSlice: VoiceTransportConfig): string {
  const path = voiceSlice.options?.path;
  return typeof path === 'string' && path.length > 0 ? path : '/api/voice/:voiceName/stream';
}

function normalizeAudioFormat(audioFormat: string | undefined): string {
  if (!audioFormat) return DEFAULT_AUDIO_FORMAT;
  if (audioFormat === 'pcm16-16k') return DEFAULT_AUDIO_FORMAT;
  if (audioFormat === 'pcm16-24k') return 'pcm16;rate=24000;channels=1';
  return audioFormat;
}

function decodeControlFrame(
  raw: Buffer | string,
): { value: Record<string, unknown> } | { error: string } {
  try {
    const text = typeof raw === 'string' ? raw : raw.toString('utf-8');
    const value = JSON.parse(text) as Record<string, unknown>;
    return { value };
  } catch {
    return { error: 'Expected JSON control frame' };
  }
}
