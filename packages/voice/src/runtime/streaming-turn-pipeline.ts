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
 * Upper bound on concurrent sentences synthesized when a provider explicitly
 * opts in via `maxConcurrentSynthesis` (current sentence being published plus
 * one lookahead sentence prefetching in the background). Audio playback always
 * remains strictly ordered.
 */
const MAX_TTS_PREFETCH_CONCURRENCY = 2;

/**
 * Byte-based backpressure ceiling per prefetched audio stream so a fast
 * producer cannot buffer unbounded audio while the consumer is blocked.
 */
const MAX_PREFETCH_BUFFER_BYTES = 256 * 1024;

/**
 * Bounded safety timeout when awaiting in-flight TTS stream cleanup on teardown
 * (barge-in or failure). Ensures normal async cleanup finishes before the next
 * turn starts on serial providers while preventing a provider that ignores
 * AbortSignal from stalling teardown indefinitely.
 */
const STREAM_TEARDOWN_TIMEOUT_MS = 500;

/**
 * Private sentinel distinguishing "no error recorded" from a rejected promise
 * whose rejection reason is `undefined` (e.g. `Promise.reject()`).
 */
const NO_ERROR = Symbol('no-error');

/**
 * Deduplicates `transportProvider.resetAudioOutput()` per `(transportProvider, abortSignal)`
 * once `abortSignal.aborted` is `true`, so `runStreamingTurnPipeline`'s abort handler and
 * `VoiceSessionController.bargeIn()` share one immediate reset without double-resetting,
 * suppressing resets on other transports sharing the same signal, or blocking later resets
 * after non-abort failures on a reusable session-long signal.
 */
const audioOutputResetByTransportAndSignal = new WeakMap<
  TransportProvider,
  WeakMap<AbortSignal, Promise<void>>
>();

export function resetTransportAudioOutput(
  transportProvider: TransportProvider,
  abortSignal?: AbortSignal,
): Promise<void> | undefined {
  const shouldDeduplicate = abortSignal?.aborted === true;
  if (shouldDeduplicate && abortSignal) {
    const existing = audioOutputResetByTransportAndSignal.get(transportProvider)?.get(abortSignal);
    if (existing) return existing;
  }
  const reset = transportProvider.resetAudioOutput;
  if (!reset) return undefined;
  let promise: Promise<void>;
  try {
    promise = Promise.resolve(reset.call(transportProvider)).catch(() => {});
  } catch {
    promise = Promise.resolve();
  }
  if (shouldDeduplicate && abortSignal) {
    let bySignal = audioOutputResetByTransportAndSignal.get(transportProvider);
    if (!bySignal) {
      bySignal = new WeakMap<AbortSignal, Promise<void>>();
      audioOutputResetByTransportAndSignal.set(transportProvider, bySignal);
    }
    bySignal.set(abortSignal, promise);
  }
  return promise;
}

async function settleWithTimeout(promise: Promise<unknown>, timeoutMs: number): Promise<void> {
  if (timeoutMs <= 0) return;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      promise,
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, timeoutMs);
        timer.unref?.();
      }),
    ]);
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
  }
}

interface PrefetchedAudioStream {
  readonly chunks: Uint8Array[];
  bufferedBytes: number;
  done: boolean;
  error: unknown;
  notify?: () => void;
  notifySpace?: () => void;
  readonly abort: () => void;
  readonly donePromise: Promise<void>;
}

type QueuedTtsWorkItem =
  | { kind: 'client'; text: string }
  | { kind: 'server'; stream: PrefetchedAudioStream };

function resolveMaxConcurrentSynthesis(ttsProvider: TTSProvider): number {
  const configured =
    ttsProvider.maxConcurrentSynthesis ?? ttsProvider.capabilities.maxConcurrentSynthesis;
  if (typeof configured !== 'number' || !Number.isFinite(configured) || configured < 1) {
    return 1;
  }
  return Math.min(MAX_TTS_PREFETCH_CONCURRENCY, Math.floor(configured));
}

async function raceWithAbort<T>(
  promise: Promise<T>,
  signal: AbortSignal,
): Promise<{ aborted: true } | { aborted: false; value: T }> {
  if (signal.aborted) {
    // Swallow any late rejection from an abandoned async operation.
    void promise.catch(() => {});
    return { aborted: true };
  }
  return await new Promise<{ aborted: true } | { aborted: false; value: T }>((resolve, reject) => {
    let settled = false;
    const onAbort = () => {
      if (settled) return;
      settled = true;
      // Swallow any late rejection after abort so Node never sees an unhandled rejection.
      void promise.catch(() => {});
      resolve({ aborted: true });
    };
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (value) => {
        if (settled) return;
        settled = true;
        signal.removeEventListener('abort', onAbort);
        resolve({ aborted: false, value });
      },
      (error: unknown) => {
        if (settled) return;
        settled = true;
        signal.removeEventListener('abort', onAbort);
        reject(error);
      },
    );
  });
}

export async function runStreamingTurnPipeline(
  args: StreamingTurnPipelineArgs,
): Promise<{ responseText: string }> {
  const maxConcurrency = resolveMaxConcurrentSynthesis(args.ttsProvider);
  const chunker = createSentenceChunker();
  const utteranceQueue: string[] = [];
  const utteranceWaiters: Array<() => void> = [];
  let brainDone = false;
  let brainError: Error | undefined;
  let playingEmitted = false;
  const capturedDeltas: string[] = [];
  let pendingDeltas = Promise.resolve();

  const pipelineAbort = new AbortController();
  let audioOutputResetPromise: Promise<void> | undefined;
  let awaitedAudioOutputResetPromise: Promise<void> | undefined;
  let teardownDeadlineMs: number | undefined;
  const getTeardownRemainingMs = (): number => {
    if (teardownDeadlineMs === undefined) {
      teardownDeadlineMs = Date.now() + STREAM_TEARDOWN_TIMEOUT_MS;
    }
    return Math.max(0, teardownDeadlineMs - Date.now());
  };
  const resetAudioOutputOnce = (): void => {
    if (audioOutputResetPromise) return;
    audioOutputResetPromise = resetTransportAudioOutput(args.transportProvider, args.abortSignal);
  };
  const wakeAllUtteranceWaiters = () => {
    while (utteranceWaiters.length > 0) {
      utteranceWaiters.shift()?.();
    }
  };
  const onExternalAbort = () => {
    resetAudioOutputOnce();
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
    if (pipelineAbort.signal.aborted) return undefined;
    return utteranceQueue.shift();
  };

  const startPrefetch = (
    synthesizeStream: NonNullable<TTSProvider['synthesizeStream']>,
    ttsText: string,
    onError: (error: unknown) => void,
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

    const wakeConsumer = () => {
      const notify = entry.notify;
      entry.notify = undefined;
      notify?.();
    };

    const wakeProducer = () => {
      const notifySpace = entry.notifySpace;
      entry.notifySpace = undefined;
      notifySpace?.();
    };

    const entry: PrefetchedAudioStream = {
      chunks: [],
      bufferedBytes: 0,
      done: false,
      error: NO_ERROR,
      abort: () => {
        if (!sentenceAbort.signal.aborted) {
          sentenceAbort.abort();
        }
        entry.done = true;
        entry.chunks.length = 0;
        entry.bufferedBytes = 0;
        wakeConsumer();
        wakeProducer();
      },
      donePromise: Promise.resolve(),
    };

    const waitForBufferSpace = async (
      incomingBytes: number,
      signal: AbortSignal,
    ): Promise<void> => {
      while (
        entry.bufferedBytes > 0 &&
        entry.bufferedBytes + incomingBytes > MAX_PREFETCH_BUFFER_BYTES &&
        !signal.aborted
      ) {
        await new Promise<void>((resolve) => {
          const finish = () => {
            signal.removeEventListener('abort', onAbort);
            if (entry.notifySpace === finish) {
              entry.notifySpace = undefined;
            }
            resolve();
          };
          const onAbort = () => finish();
          entry.notifySpace = finish;
          signal.addEventListener('abort', onAbort, { once: true });
        });
      }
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
          // Wait before snapshotting/pushing so buffered bytes never exceed the
          // 256 KiB ceiling when any prior chunk is already queued (a single
          // oversized chunk still enters when the queue is empty to avoid deadlock).
          await waitForBufferSpace(audioChunk.byteLength, sentenceAbort.signal);
          if (sentenceAbort.signal.aborted) return;
          // Copy before buffering so providers reusing a mutable output buffer
          // cannot overwrite previously queued audio bytes.
          const snapshot = new Uint8Array(audioChunk);
          entry.chunks.push(snapshot);
          entry.bufferedBytes += snapshot.byteLength;
          wakeConsumer();
        }
      } catch (error: unknown) {
        if (!sentenceAbort.signal.aborted) {
          entry.error = error;
          onError(error);
        }
      } finally {
        pipelineAbort.signal.removeEventListener('abort', onPipelineAbort);
        entry.done = true;
        wakeConsumer();
        wakeProducer();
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
      if (!pipelineAbort.signal.aborted) {
        enqueueUtterances(chunker.flush());
      }
      brainDone = true;
      wakeAllUtteranceWaiters();
      return responseText;
    })
    .catch((error: unknown) => {
      brainError = error instanceof Error ? error : new Error('Voice brain failed');
      brainDone = true;
      resetAudioOutputOnce();
      if (!pipelineAbort.signal.aborted) {
        pipelineAbort.abort(brainError);
      }
      wakeAllUtteranceWaiters();
      throw brainError;
    });
  // Observe brain rejections defensively in case TTS fails first while brain is still running.
  void brainPromise.catch(() => {});

  const ttsPromise = (async () => {
    const inFlight: QueuedTtsWorkItem[] = [];
    const activePumpPromises = new Set<Promise<void>>();
    let prefetchDone = false;
    let prefetchError: unknown = NO_ERROR;
    let streamError: unknown = NO_ERROR;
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
      wakeAllUtteranceWaiters();
      wakePublisher();
      wakePrefetcher();
    };
    const handleStreamError = (error: unknown) => {
      if (pipelineAbort.signal.aborted) return;
      if (streamError === NO_ERROR) {
        streamError = error;
      }
      resetAudioOutputOnce();
      cancelAllInFlight();
    };

    const onTtsPipelineAbort = () => {
      cancelAllInFlight();
    };
    pipelineAbort.signal.addEventListener('abort', onTtsPipelineAbort, { once: true });

    const prefetcher = (async () => {
      try {
        while (!pipelineAbort.signal.aborted) {
          while (inFlight.length >= maxConcurrency && !pipelineAbort.signal.aborted) {
            await new Promise<void>((resolve) => {
              notifyPrefetcher = resolve;
            });
          }
          if (pipelineAbort.signal.aborted) break;

          const utterance = await nextUtterance();
          if (!utterance || pipelineAbort.signal.aborted) break;

          const cleanedUtterance = stripVoiceAssistantMarkers(utterance);
          if (!cleanedUtterance) continue;

          let preprocessed = cleanedUtterance;
          if (args.preprocessForTts) {
            const raced = await raceWithAbort(
              args.preprocessForTts(cleanedUtterance),
              pipelineAbort.signal,
            );
            if (raced.aborted) break;
            preprocessed = raced.value;
          }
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

          const stream = startPrefetch(
            args.ttsProvider.synthesizeStream,
            ttsText,
            handleStreamError,
          );
          const donePromise = stream.donePromise;
          activePumpPromises.add(donePromise);
          void donePromise.finally(() => {
            activePumpPromises.delete(donePromise);
          });
          inFlight.push({ kind: 'server', stream });
          wakePublisher();
        }
      } catch (error: unknown) {
        if (!pipelineAbort.signal.aborted) {
          if (prefetchError === NO_ERROR) {
            prefetchError = error;
          }
          resetAudioOutputOnce();
        }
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
        if (pipelineAbort.signal.aborted) break;

        const item = inFlight[0];
        if (!item) {
          if (prefetchError !== NO_ERROR) throw prefetchError;
          break;
        }

        if (item.kind === 'client') {
          if (args.onEvent) {
            const spoke = await raceWithAbort(
              Promise.resolve(args.onEvent({ type: 'tts.speak', text: item.text })),
              pipelineAbort.signal,
            );
            if (spoke.aborted) break;
          }
          if (pipelineAbort.signal.aborted) break;
          if (!playingEmitted) {
            if (args.onEvent) {
              const playing = await raceWithAbort(
                Promise.resolve(args.onEvent(createAgentStateEvent('Playing'))),
                pipelineAbort.signal,
              );
              if (playing.aborted) break;
            }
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
          if (pipelineAbort.signal.aborted) break;

          if (stream.chunks.length > 0) {
            const audioChunk = stream.chunks.shift();
            if (audioChunk) {
              stream.bufferedBytes = Math.max(0, stream.bufferedBytes - audioChunk.byteLength);
              stream.notifySpace?.();
              if (!playingEmitted) {
                if (args.onEvent) {
                  const playing = await raceWithAbort(
                    Promise.resolve(args.onEvent(createAgentStateEvent('Playing'))),
                    pipelineAbort.signal,
                  );
                  if (playing.aborted) break;
                }
                playingEmitted = true;
                if (pipelineAbort.signal.aborted) break;
              }
              if (args.onAudioChunk) {
                const chunked = await raceWithAbort(
                  Promise.resolve(args.onAudioChunk(audioChunk)),
                  pipelineAbort.signal,
                );
                if (chunked.aborted) break;
              }
              if (pipelineAbort.signal.aborted) break;
              if (args.transportProvider.publishAudio) {
                const published = await raceWithAbort(
                  Promise.resolve(args.transportProvider.publishAudio(audioChunk)),
                  pipelineAbort.signal,
                );
                if (published.aborted) {
                  resetAudioOutputOnce();
                  break;
                }
              }
            }
            continue;
          }

          if (stream.error !== NO_ERROR) {
            throw stream.error;
          }
          if (stream.done) {
            break;
          }
        }

        if (pipelineAbort.signal.aborted) break;
        inFlight.shift();
        wakePrefetcher();
      }
      // Internal synthesis or prefetch errors abort pipelineAbort to stop in-flight work
      // immediately (even when a lookahead sentence fails while an earlier sentence is stalled),
      // but must still reject the turn unless cancelled externally.
      if (streamError !== NO_ERROR && !args.abortSignal?.aborted) {
        throw streamError;
      }
      if (prefetchError !== NO_ERROR && !args.abortSignal?.aborted) {
        throw prefetchError;
      }
    } catch (error: unknown) {
      resetAudioOutputOnce();
      throw error;
    } finally {
      pipelineAbort.signal.removeEventListener('abort', onTtsPipelineAbort);
      cancelAllInFlight();
      await prefetcher;
      const cleanupTasks: Promise<unknown>[] = [...activePumpPromises];
      if (audioOutputResetPromise && awaitedAudioOutputResetPromise !== audioOutputResetPromise) {
        awaitedAudioOutputResetPromise = audioOutputResetPromise;
        cleanupTasks.push(audioOutputResetPromise);
      }
      if (cleanupTasks.length > 0) {
        await settleWithTimeout(Promise.allSettled(cleanupTasks), getTeardownRemainingMs());
      }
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
    if (!pipelineAbort.signal.aborted) {
      pipelineAbort.abort();
    }
    wakeAllUtteranceWaiters();
    await ttsPromise.catch(() => {});
    if (audioOutputResetPromise && awaitedAudioOutputResetPromise !== audioOutputResetPromise) {
      awaitedAudioOutputResetPromise = audioOutputResetPromise;
      await settleWithTimeout(audioOutputResetPromise, getTeardownRemainingMs());
    }
    args.abortSignal?.removeEventListener('abort', onExternalAbort);
  }
}
