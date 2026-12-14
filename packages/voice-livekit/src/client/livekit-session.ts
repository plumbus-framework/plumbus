import { ErrorCode, PlumbusError } from '@plumbus/core/errors';
import { VOICE_CSRF_COOKIE_NAME, VOICE_CSRF_HEADER_NAME } from '@plumbus/voice/client';
import type { SerializedNoiseCancellation } from '@plumbus/voice/noise-cancellation';
import type { VoiceEvent } from '@plumbus/voice/provider-kit';
import { createVoiceEventReceiver, VOICE_EVENT_STREAM_TOPIC } from '../event-data/index.js';
import {
  applyClientNoiseCancellation,
  micConstraintsForNoiseCancellation,
  resolvedNoiseCancellationFromToken,
} from './client-noise-cancellation.js';
import {
  coerceVoiceEvent,
  isAgentAudioPublication,
  isAgentParticipant,
  normalizeBrowserCapturedPcm16,
  parseLiveKitVoiceDataPayload,
  resolveAgentAudioTrackName,
} from './session-helpers.js';

const controlTextEncoder = new TextEncoder();

export interface LiveKitVoiceSessionOptions {
  voiceName: string;
  tokenUrl: string;
  authHeader?: string;
  tokenRequestBody?: Record<string, unknown>;
  onEvent?: (event: VoiceEvent | Record<string, unknown>) => void;
  onAudioChunk?: (chunk: Uint8Array) => void;
  /**
   * Identity of the agent participant. When set, events and agent audio are
   * accepted only from this identity; otherwise only from LiveKit agent
   * participants or the `joinVoiceRoomSession()` worker for `voiceName`.
   */
  agentIdentity?: string;
}

export interface LiveKitVoiceSessionPtt {
  down(): Promise<void>;
  up(payload?: Record<string, unknown>): Promise<void>;
}

export interface LiveKitVoiceSession {
  connect(): Promise<void>;
  sendControl(payload: Record<string, unknown>): Promise<void>;
  disconnect(): Promise<void>;
  ptt: LiveKitVoiceSessionPtt;
}

interface LiveKitTokenResponse {
  url: string;
  token: string;
  room: string;
  identity: string;
  audioTrackName?: string;
  agentAudioTrackName?: string;
  mode?: string;
  noiseCancellation?: SerializedNoiseCancellation;
}

/**
 * The `plumbus_voice_csrf` cookie the voice routes set on cookie-authenticated
 * requests when `csrfSecret` + `externalBaseUrl` are configured. Echoing it in the
 * `x-plumbus-voice-csrf` header is what lets a second `/token` call pass the CSRF check.
 */
function readVoiceCsrfCookie(): string | undefined {
  const cookieHeader = (globalThis as { document?: { cookie?: string } }).document?.cookie;
  if (!cookieHeader) return undefined;
  for (const part of cookieHeader.split(';')) {
    const eq = part.indexOf('=');
    if (eq < 0 || part.slice(0, eq).trim() !== VOICE_CSRF_COOKIE_NAME) continue;
    try {
      return decodeURIComponent(part.slice(eq + 1).trim()) || undefined;
    } catch {
      return undefined;
    }
  }
  return undefined;
}

export async function createLiveKitVoiceSession(
  options: LiveKitVoiceSessionOptions,
): Promise<LiveKitVoiceSession> {
  let livekit: typeof import('livekit-client');
  try {
    livekit = await import('livekit-client');
  } catch (error) {
    throw new PlumbusError(
      ErrorCode.DependencyViolation,
      'livekit-client is required for createLiveKitVoiceSession — install it as a dependency of your app',
      { cause: String(error) },
    );
  }

  const csrfToken = readVoiceCsrfCookie();
  const tokenResponse = await fetch(options.tokenUrl, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      ...(options.authHeader ? { authorization: options.authHeader } : {}),
      ...(csrfToken ? { [VOICE_CSRF_HEADER_NAME]: csrfToken } : {}),
    },
    body: JSON.stringify({ voiceName: options.voiceName, ...options.tokenRequestBody }),
  });
  if (!tokenResponse.ok) {
    throw new PlumbusError(
      ErrorCode.Internal,
      `Failed to mint LiveKit voice token (${tokenResponse.status})`,
      { status: tokenResponse.status },
    );
  }

  const body = (await tokenResponse.json()) as LiveKitTokenResponse;
  const agentAudioTrackName = resolveAgentAudioTrackName(body);
  const noiseCancellation = resolvedNoiseCancellationFromToken(body.noiseCancellation);
  const room = new livekit.Room();
  const audioCaptureCleanups = new Map<string, () => void>();
  const attachedAudioElements = new Map<string, HTMLMediaElement>();
  let activeAgentAudioTrackSid: string | undefined;
  const expectedAgent = { voiceName: options.voiceName, agentIdentity: options.agentIdentity };
  const fromAgent = (participant: Parameters<typeof isAgentParticipant>[0]): boolean => {
    if (isAgentParticipant(participant, expectedAgent)) return true;
    console.debug('[voice-client] ignored data from a non-agent participant', {
      participant: participant?.identity,
    });
    return false;
  };

  const makeReceiver = () =>
    createVoiceEventReceiver(
      (payload) => {
        const parsed = parseLiveKitVoiceDataPayload(payload);
        const event = coerceVoiceEvent(parsed);
        console.info('[voice-client] data event received', {
          type: typeof event === 'object' && event !== null ? event.type : undefined,
        });
        options.onEvent?.(event);
      },
      () =>
        options.onEvent?.({
          type: 'error',
          code: 'voice.invalid_message',
          message: 'Invalid or oversized voice event stream',
        }),
    );
  let eventReceiver = makeReceiver();
  room.on(livekit.RoomEvent.DataReceived, (payload, participant) => {
    // Packets without a participant come from the LiveKit server API.
    if (participant && !fromAgent(participant)) return;
    eventReceiver.packet(payload);
  });
  room.registerTextStreamHandler?.(VOICE_EVENT_STREAM_TOPIC, (reader, participantInfo) => {
    const identity = participantInfo?.identity;
    if (identity !== undefined && !fromAgent(room.remoteParticipants.get(identity))) return;
    eventReceiver.stream(reader);
  });

  const attachedAudioTracks = new Map<string, import('livekit-client').RemoteTrack>();

  const releaseAgentAudio = (trackSid: string) => {
    audioCaptureCleanups.get(trackSid)?.();
    audioCaptureCleanups.delete(trackSid);
    const track = attachedAudioTracks.get(trackSid);
    attachedAudioTracks.delete(trackSid);
    const element = attachedAudioElements.get(trackSid);
    if (element) {
      try {
        (element as HTMLMediaElement).pause?.();
      } catch {
        // ignore
      }
      try {
        (track as { detach?: (el?: HTMLMediaElement) => unknown } | undefined)?.detach?.(
          element as HTMLMediaElement,
        );
      } catch {
        // ignore
      }
      try {
        if ('srcObject' in element) {
          (element as HTMLMediaElement).srcObject = null;
        }
      } catch {
        // ignore
      }
      element.remove?.();
      attachedAudioElements.delete(trackSid);
      console.info('[voice-client] removed agent audio sink', {
        trackSid,
        sinkCount: attachedAudioElements.size,
      });
    }
    if (activeAgentAudioTrackSid === trackSid) {
      activeAgentAudioTrackSid = undefined;
    }
  };

  const removeAllAgentAudioSinks = () => {
    for (const trackSid of [...attachedAudioElements.keys()]) {
      releaseAgentAudio(trackSid);
    }
    for (const cleanup of audioCaptureCleanups.values()) {
      cleanup();
    }
    audioCaptureCleanups.clear();
    activeAgentAudioTrackSid = undefined;
  };

  const subscribeAgentAudio = (
    track: import('livekit-client').RemoteTrack,
    publication: import('livekit-client').RemoteTrackPublication,
    participant: import('livekit-client').RemoteParticipant | undefined,
  ) => {
    if (!livekit.isAudioTrack(track)) {
      console.info('[voice-client] ignored non-audio track', {
        trackName: publication.trackName,
      });
      return;
    }
    if (!isAgentAudioPublication(publication, agentAudioTrackName)) {
      console.info('[voice-client] ignored remote audio track', {
        trackName: publication.trackName,
        expectedTrackName: agentAudioTrackName,
      });
      return;
    }
    if (!isAgentParticipant(participant, expectedAgent)) {
      console.info('[voice-client] ignored agent audio track from a non-agent participant', {
        trackName: publication.trackName,
        participant: participant?.identity,
      });
      return;
    }

    if (
      activeAgentAudioTrackSid === publication.trackSid &&
      attachedAudioElements.has(publication.trackSid)
    ) {
      console.info('[voice-client] ignored duplicate agent audio subscription', {
        trackSid: publication.trackSid,
      });
      return;
    }

    if (attachedAudioElements.size > 0) {
      console.info('[voice-client] removing stale agent audio sinks', {
        count: attachedAudioElements.size,
      });
      removeAllAgentAudioSinks();
    }

    console.info('[voice-client] subscribed to agent audio track', {
      trackName: publication.trackName,
      trackSid: publication.trackSid,
    });

    // Primary, reliable playback path: attach the remote track to a media
    // element so the browser decodes and plays it directly. Web Audio capture
    // of a remote WebRTC track is unreliable across browsers (Chrome only
    // pumps the graph when the track is also sunk to a media element), so it
    // must never be the sole playback path.
    attachedAudioElements.get(publication.trackSid)?.remove?.();
    const element = track.attach();
    element.autoplay = true;
    if ('muted' in element) {
      (element as HTMLMediaElement).muted = false;
    }
    if (typeof document !== 'undefined' && document.body) {
      element.style.display = 'none';
      document.body.appendChild(element);
    }
    void (element as HTMLMediaElement).play?.()?.catch?.(() => {
      // Autoplay can be blocked until the next user gesture; the toggle click
      // that starts the session normally satisfies the gesture requirement.
    });
    attachedAudioElements.set(publication.trackSid, element);
    attachedAudioTracks.set(publication.trackSid, track);
    activeAgentAudioTrackSid = publication.trackSid;
    console.info('[voice-client] agent audio sink attached', {
      trackSid: publication.trackSid,
      sinkCount: attachedAudioElements.size,
    });

    // Optional, best-effort PCM hook (e.g. waveform visualization). Never the
    // audible playback path — the capture graph stays muted.
    if (options.onAudioChunk) {
      audioCaptureCleanups.get(publication.trackSid)?.();
      audioCaptureCleanups.set(
        publication.trackSid,
        startRemoteAudioPcm16Capture(track, options.onAudioChunk),
      );
    }
  };

  const scanExistingAgentTracks = () => {
    for (const participant of room.remoteParticipants.values()) {
      for (const publication of participant.trackPublications.values()) {
        if (publication.track && publication.isSubscribed) {
          subscribeAgentAudio(publication.track, publication, participant);
        }
      }
    }
  };

  room.on(livekit.RoomEvent.TrackSubscribed, (track, publication, participant) => {
    subscribeAgentAudio(track, publication, participant);
  });

  room.on(livekit.RoomEvent.TrackUnsubscribed, (_track, publication) => {
    releaseAgentAudio(publication.trackSid);
  });

  return {
    async connect() {
      eventReceiver.dispose();
      eventReceiver = makeReceiver();
      removeAllAgentAudioSinks();
      await room.connect(body.url, body.token);
      const micConstraints = micConstraintsForNoiseCancellation(noiseCancellation);
      await room.localParticipant.setMicrophoneEnabled(true, micConstraints, {
        // Opus DTX suppresses packets during "silence" — which can swallow the
        // soft speech onsets of quiet speakers. One mic stream's bandwidth is
        // trivial; RED adds loss resilience for the audio STT depends on.
        dtx: false,
        red: true,
      });

      const micPublication = room.localParticipant.getTrackPublication(
        livekit.Track.Source.Microphone,
      );
      const localAudioTrack = micPublication?.track;
      if (localAudioTrack && 'setProcessor' in localAudioTrack) {
        await applyClientNoiseCancellation({
          localAudioTrack: localAudioTrack as {
            setProcessor: (processor: unknown) => Promise<void>;
          },
          config: noiseCancellation,
        });
      }

      scanExistingAgentTracks();
    },
    async sendControl(payload) {
      const encoded = controlTextEncoder.encode(JSON.stringify(payload));
      await room.localParticipant.publishData(encoded, { reliable: true });
    },
    async disconnect() {
      eventReceiver.dispose();
      removeAllAgentAudioSinks();
      await room.disconnect();
    },
    ptt: {
      async down() {
        const encoded = controlTextEncoder.encode(JSON.stringify({ type: 'ptt.down' }));
        await room.localParticipant.publishData(encoded, { reliable: true });
      },
      async up(payload = {}) {
        const encoded = controlTextEncoder.encode(JSON.stringify({ type: 'ptt.up', ...payload }));
        await room.localParticipant.publishData(encoded, { reliable: true });
      },
    },
  };
}

function startRemoteAudioPcm16Capture(
  track: { mediaStreamTrack: MediaStreamTrack },
  onChunk: (chunk: Uint8Array) => void,
): () => void {
  const audioContext = new AudioContext();
  const source = audioContext.createMediaStreamSource(new MediaStream([track.mediaStreamTrack]));
  const processor = audioContext.createScriptProcessor(4096, 1, 1);
  const silentGain = audioContext.createGain();
  silentGain.gain.value = 0;

  processor.onaudioprocess = (event) => {
    onChunk(
      normalizeBrowserCapturedPcm16(
        event.inputBuffer.getChannelData(0),
        event.inputBuffer.sampleRate,
      ),
    );
  };

  source.connect(processor);
  processor.connect(silentGain);
  silentGain.connect(audioContext.destination);
  void audioContext.resume();

  return () => {
    processor.onaudioprocess = null;
    processor.disconnect();
    source.disconnect();
    silentGain.disconnect();
    void audioContext.close();
  };
}
