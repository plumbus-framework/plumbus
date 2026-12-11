import type { ChatEvent } from '@plumbus/chat';

const DEFAULT_MAX_SSE_BUFFER_CHARS = 1024 * 1024;

export interface ReadChatStreamOptions {
  /** Maximum buffered characters without an SSE delimiter before aborting (default: 1 MiB). */
  maxBufferChars?: number;
}

export async function* readChatStream(
  response: Response,
  options?: ReadChatStreamOptions,
): AsyncIterable<ChatEvent> {
  if (!response.body) return;
  const maxBufferChars = options?.maxBufferChars ?? DEFAULT_MAX_SSE_BUFFER_CHARS;
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  let reachedEof = false;

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) {
        reachedEof = true;
        break;
      }
      buffer += decoder.decode(value, { stream: true });
      const parts = buffer.split('\n\n');
      buffer = parts.pop() ?? '';
      for (const part of parts) {
        if (part.length > maxBufferChars) {
          throw new Error(`Chat SSE frame exceeded maximum buffer size (${maxBufferChars} chars)`);
        }
        const line = part.split('\n').find((l) => l.startsWith('data: '));
        if (!line) continue;
        const json = line.slice(6);
        if (!json.trim()) continue;
        yield JSON.parse(json) as ChatEvent;
      }
      if (buffer.length > maxBufferChars) {
        throw new Error(`Chat SSE frame exceeded maximum buffer size (${maxBufferChars} chars)`);
      }
    }
  } finally {
    if (!reachedEof) {
      await reader.cancel().catch(() => {});
    }
    reader.releaseLock();
  }
}
