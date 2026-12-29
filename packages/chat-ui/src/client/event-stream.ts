import type { ChatEvent } from '@plumbus/chat';

const DEFAULT_MAX_SSE_BUFFER_CHARS = 1024 * 1024;
const NEWLINE_CODE = 10; // '\n'

export interface ReadChatStreamOptions {
  /** Maximum buffered characters without an SSE delimiter before aborting (default: 1 MiB). */
  maxBufferChars?: number;
}

function maxBufferError(maxBufferChars: number): Error {
  return new Error(`Chat SSE frame exceeded maximum buffer size (${maxBufferChars} chars)`);
}

function parseSseFrame(frame: string): ChatEvent | undefined {
  let dataStart: number;
  if (frame.startsWith('data: ')) {
    dataStart = 6;
  } else {
    const idx = frame.indexOf('\ndata: ');
    if (idx === -1) return undefined;
    dataStart = idx + 7;
  }
  const lineEnd = frame.indexOf('\n', dataStart);
  const json = lineEnd === -1 ? frame.slice(dataStart) : frame.slice(dataStart, lineEnd);
  if (!json.trim()) return undefined;
  return JSON.parse(json) as ChatEvent;
}

function flushPendingWithoutTrailingNewline(pending: string[]): string {
  const lastIndex = pending.length - 1;
  const last = pending[lastIndex];
  if (last === undefined) return '';
  if (last.length === 1) {
    pending.pop();
  } else {
    pending[lastIndex] = last.slice(0, -1);
  }
  if (pending.length === 0) return '';
  const frame = pending.length === 1 ? (pending[0] ?? '') : pending.join('');
  pending.length = 0;
  return frame;
}

function flushPendingWithSegment(pending: string[], seg: string): string {
  if (pending.length === 0) return seg;
  let frame: string;
  if (pending.length === 1) {
    const first = pending[0] ?? '';
    frame = seg.length === 0 ? first : first + seg;
  } else {
    if (seg.length > 0) pending.push(seg);
    frame = pending.join('');
  }
  pending.length = 0;
  return frame;
}

export async function* readChatStream(
  response: Response,
  options?: ReadChatStreamOptions,
): AsyncIterable<ChatEvent> {
  if (!response.body) return;
  const maxBufferChars = options?.maxBufferChars ?? DEFAULT_MAX_SSE_BUFFER_CHARS;
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  const pending: string[] = [];
  let pendingChars = 0;
  let trailingNewline = false;
  let reachedEof = false;

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) {
        reachedEof = true;
        decoder.decode();
        break;
      }
      const chunk = decoder.decode(value, { stream: true });
      if (chunk.length === 0) continue;

      let pos = 0;
      if (trailingNewline && chunk.charCodeAt(0) === NEWLINE_CODE) {
        const frameLen = pendingChars - 1;
        if (frameLen > maxBufferChars) {
          throw maxBufferError(maxBufferChars);
        }
        const frame = flushPendingWithoutTrailingNewline(pending);
        pendingChars = 0;
        trailingNewline = false;
        const evt = parseSseFrame(frame);
        if (evt !== undefined) yield evt;
        pos = 1;
      }

      while (pos < chunk.length) {
        const delim = chunk.indexOf('\n\n', pos);
        if (delim === -1) {
          const tailLen = chunk.length - pos;
          const nextPendingChars = pendingChars + tailLen;
          if (nextPendingChars > maxBufferChars) {
            throw maxBufferError(maxBufferChars);
          }
          const tail = pos === 0 ? chunk : chunk.slice(pos);
          pending.push(tail);
          pendingChars = nextPendingChars;
          trailingNewline = tail.charCodeAt(tail.length - 1) === NEWLINE_CODE;
          break;
        }

        const segLen = delim - pos;
        if (pendingChars + segLen > maxBufferChars) {
          throw maxBufferError(maxBufferChars);
        }
        const seg = segLen === 0 ? '' : chunk.slice(pos, delim);
        const frame = flushPendingWithSegment(pending, seg);
        pendingChars = 0;
        trailingNewline = false;
        const evt = parseSseFrame(frame);
        if (evt !== undefined) yield evt;
        pos = delim + 2;
      }
    }
  } finally {
    if (!reachedEof) {
      await reader.cancel().catch(() => {});
    }
    reader.releaseLock();
  }
}
