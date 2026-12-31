import type { VoiceUsageRecord } from '../../types/cost.js';
import type { DeliveryTone } from '../../types/voice.js';
import type { TTSProviderCapabilities } from './capabilities.js';

export interface TTSProvider {
  readonly capabilities: TTSProviderCapabilities;
  /**
   * Optional per-instance override for `capabilities.maxConcurrentSynthesis`
   * (for example, when concurrency depends on transport mode such as WebSocket
   * pooling vs HTTP). Defaults to `capabilities.maxConcurrentSynthesis ?? 1`.
   */
  readonly maxConcurrentSynthesis?: number;
  mapDeliveryTone(tone: DeliveryTone): unknown;
  applyDeliveryToText?(text: string, tone: DeliveryTone): string;
  synthesizeStream?(text: string, params: unknown, signal?: AbortSignal): AsyncIterable<Uint8Array>;
  abortGeneration?(generationId: string): void | Promise<void>;
  abortAll?(): void | Promise<void>;
  flush?(): Promise<void> | void;
  /**
   * `true` when `usage()` returns a running total for the provider instance: each turn is then
   * charged only what was added since the previous one. Leave unset when `usage()` returns the
   * usage of the last turn.
   */
  readonly usageIsCumulative?: boolean;
  usage?(): VoiceUsageRecord[];
}
