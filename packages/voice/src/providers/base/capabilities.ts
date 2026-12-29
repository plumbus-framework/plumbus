import type { VoiceModelOption } from '../../types/provider.js';

export type STTExecutionSite = 'server' | 'client';
export type TTSExecutionSite = 'server' | 'client';
export type DeliveryAxis = 'pace' | 'warmth' | 'energy' | 'emotion';
export type ToneSupport = 'full' | 'partial' | 'pace-only' | 'none';
export type DeliveryMode = 'native-params' | 'inline-text-tags' | 'client-delegated' | 'none';

export interface ProviderCredentialField {
  field: string;
  required: boolean;
}

export interface ProviderDescriptor {
  id: string;
  kind: 'stt' | 'tts' | 'transport';
  displayName: string;
  credentialSchema: ProviderCredentialField[];
  hosting?: 'cloud' | 'browser' | 'self-hosted';
}

export interface STTProviderCapabilities extends ProviderDescriptor {
  kind: 'stt';
  knownModels?: readonly VoiceModelOption[];
  /** Custom providers report increments unless they opt into lifetime counters. */
  usageMode?: 'incremental' | 'cumulative';
  execution: STTExecutionSite;
  streaming: boolean;
  languages: 'multilingual' | string[];
  /**
   * True when the provider emits a reliable end-of-speech signal (via
   * `onEndpoint`). The continuous-session controller then drives turns purely
   * from that signal and skips its silence-timer failsafe (unless an app
   * explicitly re-enables it with a positive `stt.options.endpointSilenceMs`).
   */
  endpointDetection?: boolean;
}

export interface TTSProviderCapabilities extends ProviderDescriptor {
  kind: 'tts';
  knownModels?: readonly VoiceModelOption[];
  /** Custom providers report increments unless they opt into lifetime counters. */
  usageMode?: 'incremental' | 'cumulative';
  execution: TTSExecutionSite;
  streaming: boolean;
  toneSupport: ToneSupport;
  deliveryAxes: DeliveryAxis[];
  deliveryMode: DeliveryMode;
  languageBoost?: boolean;
  hebrewQuality?: 'strong' | 'good' | 'limited' | 'unknown';
  /**
   * Maximum number of concurrent `synthesizeStream` calls this provider safely
   * supports (for example, `2` for bounded 1-sentence lookahead prefetching).
   * Defaults to `1` (strictly serial synthesis) so stateful single-socket
   * providers are never driven concurrently unless they explicitly opt in.
   */
  maxConcurrentSynthesis?: number;
}

export interface TransportProviderCapabilities extends ProviderDescriptor {
  kind: 'transport';
  realtime: boolean;
  modes: string[];
}
