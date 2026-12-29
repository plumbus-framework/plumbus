import type { ChatEvent } from '@plumbus/chat';
import { describe, expect, it, vi } from 'vitest';
import { readChatStream } from '../event-stream.js';

const encoder = new TextEncoder();

function responseFromChunks(chunks: Uint8Array[], onCancel?: () => void): Response {
  let index = 0;
  const stream = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (index >= chunks.length) {
        controller.close();
        return;
      }
      const next = chunks[index++];
      if (next !== undefined) {
        controller.enqueue(next);
      }
    },
    cancel: onCancel,
  });
  return new Response(stream);
}

function responseFromBytes(bytes: Uint8Array, chunkSize: number, onCancel?: () => void): Response {
  let offset = 0;
  const stream = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (offset >= bytes.byteLength) {
        controller.close();
        return;
      }
      const end = Math.min(offset + chunkSize, bytes.byteLength);
      controller.enqueue(bytes.subarray(offset, end));
      offset = end;
    },
    cancel: onCancel,
  });
  return new Response(stream);
}

async function collect(
  response: Response,
  options?: { maxBufferChars?: number },
): Promise<ChatEvent[]> {
  const events: ChatEvent[] = [];
  for await (const evt of readChatStream(response, options)) {
    events.push(evt);
  }
  return events;
}

describe('readChatStream', () => {
  it('returns no events when response.body is null', async () => {
    const res = new Response(null);
    expect(await collect(res)).toEqual([]);
  });

  it('handles 1-byte chunks splitting \\n\\n, data: prefix, and multi-byte UTF-8 emojis', async () => {
    const emojiPayload = 'Hello 🚀 世界 café 👨‍👩‍👧‍👦 end';
    const raw =
      `event: message\ndata: ${JSON.stringify({ type: 'message.delta', text: emojiPayload })}\n\n` +
      `data: ${JSON.stringify({ type: 'turn.completed', turnId: 't-utf8', usage: { tokensIn: 1, tokensOut: 2 }, cost: 0 })}\n\n`;

    const events = await collect(responseFromBytes(encoder.encode(raw), 1));
    expect(events).toEqual([
      { type: 'message.delta', text: emojiPayload },
      {
        type: 'turn.completed',
        turnId: 't-utf8',
        usage: { tokensIn: 1, tokensOut: 2 },
        cost: 0,
      },
    ]);
  });

  it('handles \\n\\n split precisely across two chunks and consecutive delimiters', async () => {
    const chunks = [
      encoder.encode('data: {"type":"message.delta","text":"a"}\n'),
      encoder.encode('\n'),
      encoder.encode('\n\n'),
      encoder.encode('\ndata: {"type":"message.delta","text":"b"}\n'),
      encoder.encode('\n\ndata: {"type":"message.delta","text":"c"}\n\n'),
    ];
    const events = await collect(responseFromChunks(chunks));
    expect(events).toEqual([
      { type: 'message.delta', text: 'a' },
      { type: 'message.delta', text: 'b' },
      { type: 'message.delta', text: 'c' },
    ]);
  });

  it('handles multiple events in one chunk, empty chunks, comments/keepalives, and event: headers', async () => {
    const chunks = [
      new Uint8Array(0),
      encoder.encode(':ping\n\n'),
      encoder.encode(
        ': keepalive comment\nevent: heartbeat\n\n' +
          'id: 42\nevent: message.delta\ndata: {"type":"message.delta","text":"one"}\nretry: 1000\n\n' +
          'data:    \n\n' +
          'data:{"missing":"space"}\n\n' +
          'meta: data: not-line-start\ndata: {"type":"message.delta","text":"two"}\n\n',
      ),
      new Uint8Array(0),
    ];
    const events = await collect(responseFromChunks(chunks));
    expect(events).toEqual([
      { type: 'message.delta', text: 'one' },
      { type: 'message.delta', text: 'two' },
    ]);
  });

  it('preserves first-line data: match semantics when multiple data: lines appear in a frame', async () => {
    const raw =
      'data:   \ndata: {"type":"message.delta","text":"skipped-by-empty-first"}\n\n' +
      'event: x\ndata: {"type":"message.delta","text":"first"}\ndata: {"type":"message.delta","text":"second"}\n\n';
    const events = await collect(responseFromBytes(encoder.encode(raw), 7));
    expect(events).toEqual([{ type: 'message.delta', text: 'first' }]);
  });

  it('ignores trailing incomplete frame and truncated UTF-8 sequence at EOF without throwing', async () => {
    // 4-byte emoji 🚀 is [0xF0, 0x9F, 0x9A, 0x80]; truncate after 2 bytes at EOF.
    const valid = encoder.encode('data: {"type":"message.delta","text":"ok"}\n\n');
    const partial = encoder.encode('data: {"type":"message.delta","text":"cut');
    const truncatedUtf8 = new Uint8Array([0xf0, 0x9f]);

    const events = await collect(responseFromChunks([valid, partial, truncatedUtf8]));
    expect(events).toEqual([{ type: 'message.delta', text: 'ok' }]);
  });

  it('enforces exact maxBufferChars boundary for complete and incomplete frames', async () => {
    const frame = 'data: {"type":"message.delta","text":"ok"}';
    const exactLimit = frame.length;

    // Frame length === maxBufferChars must succeed when delimiter arrives in one chunk or as "\n\n".
    const exactPayload = encoder.encode(`${frame}\n\n`);
    expect(
      await collect(responseFromBytes(exactPayload, exactPayload.byteLength), {
        maxBufferChars: exactLimit,
      }),
    ).toEqual([{ type: 'message.delta', text: 'ok' }]);
    expect(
      await collect(responseFromChunks([encoder.encode(frame), encoder.encode('\n\n')]), {
        maxBufferChars: exactLimit,
      }),
    ).toEqual([{ type: 'message.delta', text: 'ok' }]);
    // When "\n\n" is split across 1-byte chunks, the buffered prefix includes the first "\n" (exactLimit + 1 chars).
    expect(
      await collect(responseFromBytes(exactPayload, 1), { maxBufferChars: exactLimit + 1 }),
    ).toEqual([{ type: 'message.delta', text: 'ok' }]);

    // Frame length === maxBufferChars + 1 must reject (single chunk with delimiter).
    const cancelSingle = vi.fn();
    const resSingle = responseFromBytes(exactPayload, exactPayload.byteLength, cancelSingle);
    await expect(collect(resSingle, { maxBufferChars: exactLimit - 1 })).rejects.toThrow(
      `Chat SSE frame exceeded maximum buffer size (${exactLimit - 1} chars)`,
    );
    expect(cancelSingle).toHaveBeenCalledTimes(1);
    expect(resSingle.body?.locked).toBe(false);

    // Accumulated across many small chunks without delimiter must reject once exceeded.
    const cancelAccum = vi.fn();
    const resAccum = responseFromBytes(encoder.encode(`data: ${'a'.repeat(100)}`), 8, cancelAccum);
    await expect(collect(resAccum, { maxBufferChars: 32 })).rejects.toThrow(
      'Chat SSE frame exceeded maximum buffer size (32 chars)',
    );
    expect(cancelAccum).toHaveBeenCalledTimes(1);
    expect(resAccum.body?.locked).toBe(false);
  });

  it('yields earlier valid frames before throwing on an oversized frame or trailing tail', async () => {
    const payload = encoder.encode(
      'data: {"type":"message.delta","text":"ok"}\n\n' + `data: ${'z'.repeat(120)}`,
    );
    const received: ChatEvent[] = [];
    const cancelSpy = vi.fn();
    const res = new Response(
      new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(payload);
        },
        cancel: cancelSpy,
      }),
    );

    await expect(async () => {
      for await (const evt of readChatStream(res, { maxBufferChars: 64 })) {
        received.push(evt);
      }
    }).rejects.toThrow(/maximum buffer size/);

    expect(received).toEqual([{ type: 'message.delta', text: 'ok' }]);
    expect(cancelSpy).toHaveBeenCalledTimes(1);
    expect(res.body?.locked).toBe(false);

    // Also verify valid frame followed by an oversized complete frame + another frame in one chunk.
    const completePayload = encoder.encode(
      'data: {"type":"message.delta","text":"before"}\n\n' +
        `data: {"type":"message.delta","text":"${'q'.repeat(100)}"}\n\n` +
        'data: {"type":"message.delta","text":"after"}\n\n',
    );
    const receivedComplete: ChatEvent[] = [];
    const cancelComplete = vi.fn();
    const resComplete = new Response(
      new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(completePayload);
        },
        cancel: cancelComplete,
      }),
    );
    await expect(async () => {
      for await (const evt of readChatStream(resComplete, { maxBufferChars: 64 })) {
        receivedComplete.push(evt);
      }
    }).rejects.toThrow(/maximum buffer size/);
    expect(receivedComplete).toEqual([{ type: 'message.delta', text: 'before' }]);
    expect(cancelComplete).toHaveBeenCalledTimes(1);
    expect(resComplete.body?.locked).toBe(false);
  });

  it('rejects malformed JSON and cancels/unlocks the reader', async () => {
    const cancelSpy = vi.fn();
    const res = responseFromChunks(
      [
        encoder.encode('data: {"type":"message.delta","text":"before"}\n\n'),
        encoder.encode('data: {not-json\n\n'),
        encoder.encode('data: {"type":"message.delta","text":"after"}\n\n'),
      ],
      cancelSpy,
    );
    const received: ChatEvent[] = [];

    await expect(async () => {
      for await (const evt of readChatStream(res)) {
        received.push(evt);
      }
    }).rejects.toThrow(SyntaxError);

    expect(received).toEqual([{ type: 'message.delta', text: 'before' }]);
    expect(cancelSpy).toHaveBeenCalledTimes(1);
    expect(res.body?.locked).toBe(false);
  });

  it('propagates mid-stream reader errors and releases the reader lock', async () => {
    const streamError = new Error('network reset');
    let sentFirst = false;
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (!sentFirst) {
          sentFirst = true;
          controller.enqueue(encoder.encode('data: {"type":"message.delta","text":"first"}\n\n'));
          return;
        }
        controller.error(streamError);
      },
    });
    const res = new Response(stream);
    const received: ChatEvent[] = [];

    await expect(async () => {
      for await (const evt of readChatStream(res)) {
        received.push(evt);
      }
    }).rejects.toThrow('network reset');

    expect(received).toEqual([{ type: 'message.delta', text: 'first' }]);
    expect(res.body?.locked).toBe(false);
  });

  it('decodes a 900 KB single frame in 512 B chunks with exact payload parity', async () => {
    const largeText = 'abc123🚀'.repeat(Math.floor((900 * 1024) / 10));
    const payload = encoder.encode(
      `event: message\ndata: ${JSON.stringify({ type: 'message.delta', text: largeText })}\n\n`,
    );
    const events = await collect(responseFromBytes(payload, 512));
    expect(events).toHaveLength(1);
    expect(events[0]).toEqual({ type: 'message.delta', text: largeText });
  });

  it('matches chunk-size-independent framing across varied chunk sizes', async () => {
    const raw =
      '\n\n' +
      ':ping\n\n' +
      'event: message.delta\ndata: {"type":"message.delta","text":"alpha"}\n\n\n' +
      'data: {"type":"message.delta","text":"beta 🚀"}\n\n\n\n' +
      'data:   \n\n' +
      'data: {"type":"message.delta","text":"gamma"}\n\n' +
      'data: {"type":"message.delta","text":"unterminated"}';
    const bytes = encoder.encode(raw);
    const expected = await collect(responseFromBytes(bytes, bytes.byteLength));

    for (const chunkSize of [1, 2, 3, 5, 7, 13, 64]) {
      const actual = await collect(responseFromBytes(bytes, chunkSize));
      expect(actual, `chunkSize=${chunkSize}`).toEqual(expected);
    }
  });
});
