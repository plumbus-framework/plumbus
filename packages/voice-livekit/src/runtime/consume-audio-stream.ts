import type { AudioFrame, AudioStream } from '@livekit/rtc-node';

export async function consumeAudioStream(
  stream: AudioStream,
  onFrame: (frame: AudioFrame) => Promise<void> | void,
  signal?: AbortSignal,
): Promise<void> {
  if (signal?.aborted) {
    await stream.cancel().catch(() => {});
    return;
  }
  const reader = stream.getReader();
  let reachedEof = false;
  const onAbort = () => {
    void reader.cancel().catch(() => {});
  };
  signal?.addEventListener('abort', onAbort, { once: true });
  try {
    while (!signal?.aborted) {
      const { done, value } = await reader.read();
      if (done) {
        reachedEof = true;
        break;
      }
      if (signal?.aborted) break;
      await onFrame(value);
    }
  } finally {
    signal?.removeEventListener('abort', onAbort);
    if (!reachedEof) {
      await reader.cancel().catch(() => {});
    }
    reader.releaseLock();
  }
}
