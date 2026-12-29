import type { ExecutionContext } from '@plumbus/core';
import type { TTSProvider } from '../providers/base/tts-provider.js';
import type { TransportProvider } from '../providers/base/transport-provider.js';
import type { VoiceEvent } from '../types/event.js';
import type { VoiceDefinition } from '../types/voice.js';
import { stripVoiceAssistantMarkers } from './assistant-text.js';
import { createAgentStateEvent } from './events.js';
import { createSentenceChunker } from './sentence-chunker.js';
import { applyDeliveryToneToText } from './tone-mapper.js';
import type { MappedDeliveryTone } from './tone-mapper.js';

export interface StreamingTurnPipelineArgs {
  ctx: ExecutionContext;
  voice: VoiceDefinition;
  sessionId: string;
  transcriptText: string;
  ttsProvider: TTSProvider;
  transportProvider: TransportProvider;
  mappedTone: MappedDeliveryTone;
  abortSignal?: AbortSignal;
  onEvent?: (event: VoiceEvent) => Promise<void> | void;
  onAudioChunk?: (chunk: Uint8Array) => Promise<void> | void;
  onAssistantDelta?: (delta: string) => Promise<void> | void;
  runBrain: (onDelta: (delta: string) => void | Promise<void>) => Promise<string>;
  preprocessForTts?: (text: string) => Promise<string>;
}

/**
 * Maximum number of sentences synthesized concurrently (current sentence being
 * published plus one lookahead sentence prefetching in the background). Audio
 * playback remains strictly ordered.
 */
const MAX_TTS_PREFETCH_CONCURRENCY = 2;

interface PrefetchedAudioStream {
  readonly chunks: Uint8Array[];
  done: boolean;
  error?: unknown;
  notify?: () => void;
  readonly abort: () => void;
  readonly donePromise: Promise<void>;
}

type QueuedTtsWorkItem =
  | { kind: 'client'; text: string }
  | { kind: 'server'; stream: PrefetchedAudioStream };

export async function runStreamingTurnPipeline(
  args: StreamingTurnPipelineArgs,
): Promise<{ responseText: string }> {
  const chunker = createSentenceChunker();
  const utteranceQueue: string[] = [];
  const utteranceWaiters: Array<() => void> = [];
  let brainDone = false;
  let brainError: Error | undefined;
  let playingEmitted = false;
  const capturedDeltas: string[] = [];
  let pendingDeltas = Promise.resolve();

  const pipelineAbort = new AbortController();
  const wakeAllUtteranceWaiters = () => {
    while (utteranceWaiters.length > 0) {
      utteranceWaiters.shift()?.();
    }
  };
  const onExternalAbort = () => {
    pipelineAbort.abort(args.abortSignal?.reason);
    wakeAllUtteranceWaiters();
  };
  if (args.abortSignal?.aborted) {
    pipelineAbort.abort(args.abortSignal.reason);
  } else {
    args.abortSignal?.addEventListener('abort', onExternalAbort, { once: true });
  }

  const notifyUtterance = () => {
    const waiter = utteranceWaiters.shift();
    waiter?.();
  };

  const enqueueUtterances = (utterances: string[]) => {
    if (utterances.length === 0) return;
    utteranceQueue.push(...utterances);
    notifyUtterance();
  };

  const nextUtterance = async (): Promise<string | undefined> => {
    while (utteranceQueue.length === 0) {
      if (brainError) throw brainError;
      if (brainDone) return undefined;
      if (pipelineAbort.signal.aborted) return undefined;
      await new Promise<void>((resolve) => {
        utteranceWaiters.push(resolve);
      });
    }
    return utteranceQueue.shift();
  };

  const startPrefetch = (
    synthesizeStream: NonNullable<TTSProvider['synthesizeStream']>,
    ttsText: string,
  ): PrefetchedAudioStream => {
    const sentenceAbort = new AbortController();
    const onPipelineAbort = () => {
      sentenceAbort.abort(pipelineAbort.signal.reason);
    };
    if (pipelineAbort.signal.aborted) {
      sentenceAbort.abort(pipelineAbort.signal.reason);
    } else {
      pipelineAbort.signal.addEventListener('abort', onPipelineAbort, { once: true });
    }

    const wake = () => {
      const notify = entry.notify;
      entry.notify = undefined;
      notify?.();
    };

    const entry: PrefetchedAudioStream = {
      chunks: [],
      done: false,
      abort: () => {
        if (!sentenceAbort.signal.aborted) {
          sentenceAbort.abort();
        }
        entry.done = true;
        entry.chunks.length = 0;
        wake();
      },
      donePromise: Promise.resolve(),
    };

    const pump = (async () => {
      try {
        for await (const audioChunk of synthesizeStream.call(
          args.ttsProvider,
          ttsText,
          args.mappedTone.providerParams,
          sentenceAbort.signal,
        )) {
          if (sentenceAbort.signal.aborted) return;
          entry.chunks.push(audioChunk);
          wake();
        }
      } catch (error: unknown) {
        if (!sentenceAbort.signal.aborted) {
          entry.error = error;
        }
      } finally {
        pipelineAbort.signal.removeEventListener('abort', onPipelineAbort);
        entry.done = true;
        wake();
      }
    })();
    void pump.catch(() => {});
    (entry as { donePromise: Promise<void> }).donePromise = pump;
    return entry;
  };

  const brainPromise = args
    .runBrain((delta) => {
      if (!delta || pipelineAbort.signal.aborted) return;
      // Brain callbacks may ignore the returned promise. Track and serialize
      // delivery ourselves so a network send cannot outlive the TTS queue.
      pendingDeltas = pendingDeltas.then(async () => {
        if (pipelineAbort.signal.aborted) return;
        capturedDeltas.push(delta);
        await args.onAssistantDelta?.(delta);
        // Preserve the raw token whitespace until a complete sentence is ready.
        enqueueUtterances(chunker.push(delta));
      });
      // Observe early rejections even when the brain does not await callbacks;
      // the original rejection is propagated when draining pendingDeltas below.
      void pendingDeltas.catch(() => {});
      return pendingDeltas;
    })
    .then(async (responseText) => {
      await pendingDeltas;
      enqueueUtterances(chunker.flush());
      brainDone = true;
      wakeAllUtteranceWaiters();
      return responseText;
    })
    .catch((error: unknown) => {
      brainError = error instanceof Error ? error : new Error('Voice brain failed');
      brainDone = true;
      wakeAllUtteranceWaiters();
      throw brainError;
    });

  const ttsPromise = (async () => {
    const inFlight: QueuedTtsWorkItem[] = [];
    let prefetchDone = false;
    let prefetchError: unknown;
    let notifyPublisher: (() => void) | undefined;
    let notifyPrefetcher: (() => void) | undefined;

    const wakePublisher = () => {
      const fn = notifyPublisher;
      notifyPublisher = undefined;
      fn?.();
    };
    const wakePrefetcher = () => {
      const fn = notifyPrefetcher;
      notifyPrefetcher = undefined;
      fn?.();
    };
    const cancelAllInFlight = () => {
      if (!pipelineAbort.signal.aborted) {
        pipelineAbort.abort();
      }
      for (const item of inFlight) {
        if (item.kind === 'server') {
          item.stream.abort();
        }
      }
      inFlight.length = 0;
      wakePublisher();
      wakePrefetcher();
    };

    const onTtsPipelineAbort = () => {
      cancelAllInFlight();
    };
    pipelineAbort.signal.addEventListener('abort', onTtsPipelineAbort, { once: true });

    const prefetcher = (async () => {
      try {
        while (!pipelineAbort.signal.aborted) {
          while (inFlight.length >= MAX_TTS_PREFETCH_CONCURRENCY && !pipelineAbort.signal.aborted) {
            await new Promise<void>((resolve) => {
              notifyPrefetcher = resolve;
            });
          }
          if (pipelineAbort.signal.aborted) break;

          const utterance = await nextUtterance();
          if (!utterance || pipelineAbort.signal.aborted) break;

          const cleanedUtterance = stripVoiceAssistantMarkers(utterance);
          if (!cleanedUtterance) continue;

          const preprocessed = args.preprocessForTts
            ? await args.preprocessForTts(cleanedUtterance)
            : cleanedUtterance;
          if (pipelineAbort.signal.aborted) break;

          const ttsText = applyDeliveryToneToText(
            args.ttsProvider,
            preprocessed,
            args.mappedTone.tone,
          );

          if (args.ttsProvider.capabilities.execution === 'client') {
            inFlight.push({ kind: 'client', text: ttsText });
            wakePublisher();
            continue;
          }

          if (!args.ttsProvider.synthesizeStream) continue;

          const stream = startPrefetch(args.ttsProvider.synthesizeStream, ttsText);
          inFlight.push({ kind: 'server', stream });
          wakePublisher();
        }
      } catch (error: unknown) {
        prefetchError = error;
        cancelAllInFlight();
      } finally {
        prefetchDone = true;
        wakePublisher();
      }
    })();

    try {
      while (!pipelineAbort.signal.aborted) {
        while (inFlight.length === 0 && !prefetchDone && !pipelineAbort.signal.aborted) {
          await new Promise<void>((resolve) => {
            notifyPublisher = resolve;
          });
        }
        if (pipelineAbort.signal.aborted) return;

        const item = inFlight[0];
        if (!item) {
          if (prefetchError !== undefined) throw prefetchError;
          break;
        }

        if (item.kind === 'client') {
          await args.onEvent?.({ type: 'tts.speak', text: item.text });
          if (pipelineAbort.signal.aborted) return;
          if (!playingEmitted) {
            await args.onEvent?.(createAgentStateEvent('Playing'));
            playingEmitted = true;
          }
          inFlight.shift();
          wakePrefetcher();
          continue;
        }

        const { stream } = item;
        while (!pipelineAbort.signal.aborted) {
          while (stream.chunks.length === 0 && !stream.done && !pipelineAbort.signal.aborted) {
            await new Promise<void>((resolve) => {
              stream.notify = resolve;
            });
          }
          if (pipelineAbort.signal.aborted) return;

          if (stream.chunks.length > 0) {
            const audioChunk = stream.chunks.shift();
            if (audioChunk) {
              if (!playingEmitted) {
                await args.onEvent?.(createAgentStateEvent('Playing'));
                playingEmitted = true;
                if (pipelineAbort.signal.aborted) return;
              }
              await args.onAudioChunk?.(audioChunk);
              if (pipelineAbort.signal.aborted) return;
              await args.transportProvider.publishAudio?.(audioChunk);
            }
            continue;
          }

          if (stream.error !== undefined) {
            throw stream.error;
          }
          if (stream.done) {
            break;
          }
        }

        if (pipelineAbort.signal.aborted) return;
        inFlight.shift();
        wakePrefetcher();
      }
      if (prefetchError !== undefined && !pipelineAbort.signal.aborted) {
        throw prefetchError;
      }
    } finally {
      pipelineAbort.signal.removeEventListener('abort', onTtsPipelineAbort);
      cancelAllInFlight();
      await prefetcher;
    }
  })();

  try {
    const [responseText] = await Promise.all([brainPromise, ttsPromise]);

    if (args.abortSignal?.aborted) {
      return { responseText: capturedDeltas.join('') || responseText };
    }

    const finalText = capturedDeltas.join('') || responseText;
    return { responseText: finalText };
  } finally {
    args.abortSignal?.removeEventListener('abort', onExternalAbort);
  }
}
