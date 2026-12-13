import { randomUUID } from 'node:crypto';
import type { VoiceTransportConfig } from '../../types/voice.js';
import type { TransportProviderCapabilities } from '../base/capabilities.js';
import type { TransportProviderRegistration } from '../base/provider-registration.js';
import type { TransportProvider, TransportProviderSession } from '../base/transport-provider.js';

export const MAX_WEBSOCKET_MESSAGE_BYTES = 64 * 1024;
const MAX_CONTROL_BYTES = 16 * 1024;
const MAX_PENDING_BYTES = 256 * 1024;
const MAX_OUTBOUND_BUFFER_BYTES = 8 * 1024 * 1024;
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
    send(payload: string | Uint8Array, options?: { binary?: boolean }): void;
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

export class WebSocketTransportProvider implements TransportProvider {
  readonly capabilities = WEBSOCKET_TRANSPORT_DESCRIPTOR;
  private activeSocket?: AttachWebSocketTransportArgs['socket'];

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
                : new Uint8Array(raw);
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

  publishAudio(audio: Uint8Array): void {
    const socket = this.activeSocket;
    if (!socket) return;
    if (socket.readyState !== undefined && socket.readyState !== WS_READY_STATE_OPEN) return;
    if (socket.bufferedAmount !== undefined && socket.bufferedAmount > MAX_OUTBOUND_BUFFER_BYTES) {
      // Backpressure guard: drop outbound TTS frame rather than growing ws send buffer without bound.
      return;
    }
    socket.send(audio, { binary: true });
  }

  sendData(payload: unknown): void {
    const socket = this.activeSocket;
    if (!socket) return;
    if (socket.readyState !== undefined && socket.readyState !== WS_READY_STATE_OPEN) return;
    socket.send(JSON.stringify(payload));
  }

  disconnect(): void {
    this.activeSocket?.close();
    this.activeSocket = undefined;
  }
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
