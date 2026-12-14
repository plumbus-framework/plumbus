import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  createAnthropicAdapter,
  createOpenAIAdapter,
  isProviderAPIError,
  MAX_SSE_PENDING_LINE_BYTES,
  type ProviderStreamEvent,
} from '../provider.js';

const CHUNK = 1024 * 1024;
const encoder = new TextEncoder();

/** A streamed answer: `head`, then `fillBytes` bytes of `fill` without a line break, then `tail`. */
function sseBody(args: { head?: string; fill: string; fillBytes: number; tail?: string }): {
  response: Response;
  sent: () => number;
  cancelled: () => boolean;
} {
  const unit = encoder.encode(args.fill);
  const block = new Uint8Array(Math.floor(CHUNK / unit.byteLength) * unit.byteLength);
  for (let i = 0; i < block.byteLength; i += unit.byteLength) block.set(unit, i);
  let remaining = args.fillBytes;
  let sent = 0;
  let cancelled = false;
  let stage: 'head' | 'fill' | 'tail' | 'end' = args.head ? 'head' : 'fill';
  const stream = new ReadableStream<Uint8Array>({
    pull(controller) {
      let chunk: Uint8Array | undefined;
      if (stage === 'head') {
        chunk = encoder.encode(args.head);
        stage = 'fill';
      } else if (stage === 'fill' && remaining > 0) {
        chunk = remaining >= block.byteLength ? block : block.subarray(0, remaining);
        remaining -= chunk.byteLength;
      } else if (stage === 'fill' || stage === 'tail') {
        stage = 'end';
        if (args.tail) chunk = encoder.encode(args.tail);
      }
      if (chunk === undefined) {
        controller.close();
        return;
      }
      sent += chunk.byteLength;
      controller.enqueue(chunk);
    },
    cancel() {
      cancelled = true;
    },
  });
  return {
    response: new Response(stream, {
      status: 200,
      headers: { 'Content-Type': 'text/event-stream' },
    }),
    sent: () => sent,
    cancelled: () => cancelled,
  };
}

async function collect(stream: AsyncIterable<ProviderStreamEvent>): Promise<{
  events: ProviderStreamEvent[];
  error: unknown;
}> {
  const events: ProviderStreamEvent[] = [];
  try {
    for await (const event of stream) events.push(event);
    return { events, error: undefined };
  } catch (error) {
    return { events, error };
  }
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('provider stream line limit', () => {
  it('parses a line of exactly the limit, sent in many chunks', async () => {
    const head = 'data: {"choices":[{"delta":{"content":"';
    const end = '"}}]}';
    const fillBytes = MAX_SSE_PENDING_LINE_BYTES - head.length - end.length;
    const body = sseBody({ head, fill: 'x', fillBytes, tail: `${end}\n\ndata: [DONE]\n\n` });
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(body.response));

    const adapter = createOpenAIAdapter({ apiKey: 'sk-test', model: 'gpt-4.1-mini' });
    const { events, error } = await collect(adapter.stream({ prompt: 'hi' }));

    expect(error).toBeUndefined();
    const delta = events.find((e) => e.type === 'content_delta');
    expect(delta?.delta?.length).toBe(fillBytes);
    expect(events.at(-1)?.type).toBe('done');
  });

  it('fails the stream with a ProviderAPIError once a line passes the limit', async () => {
    const body = sseBody({
      head: 'event: message_start\n',
      fill: 'x',
      fillBytes: MAX_SSE_PENDING_LINE_BYTES * 4,
    });
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(body.response));

    const adapter = createAnthropicAdapter({ apiKey: 'ant-test' });
    const { error } = await collect(adapter.stream({ prompt: 'hi', model: 'claude-test' }));

    expect(isProviderAPIError(error)).toBe(true);
    expect(error).toMatchObject({
      providerName: 'anthropic',
      retryable: false,
      attempts: 1,
      message: `Anthropic API stream sent more than ${MAX_SSE_PENDING_LINE_BYTES} bytes without ending a line`,
    });
    expect((error as { statusCode?: number }).statusCode).toBeUndefined();
    // The read stops at the first chunk past the limit (the stream pulls one ahead) and cancels.
    expect(body.sent()).toBeLessThanOrEqual(MAX_SSE_PENDING_LINE_BYTES + 3 * CHUNK);
    expect(body.cancelled()).toBe(true);
  });

  it('counts bytes, not characters', async () => {
    // '€' is three UTF-8 bytes: this line is a third of the limit in characters.
    const body = sseBody({ fill: '€', fillBytes: MAX_SSE_PENDING_LINE_BYTES + 3 });
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(body.response));

    const adapter = createOpenAIAdapter({ apiKey: 'sk-test', model: 'gpt-4.1-mini' });
    const { error } = await collect(adapter.stream({ prompt: 'hi' }));

    expect(error).toMatchObject({ name: 'ProviderAPIError', providerName: 'openai' });
  });

  it('yields the events before an oversized line that arrives in the same chunk', async () => {
    const first = 'data: {"choices":[{"delta":{"content":"before"}}]}\n\n';
    const oversized = `${first}data: ${'x'.repeat(MAX_SSE_PENDING_LINE_BYTES)}`;
    const response = new Response(encoder.encode(oversized), {
      status: 200,
      headers: { 'Content-Type': 'text/event-stream' },
    });
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(response));

    const adapter = createOpenAIAdapter({ apiKey: 'sk-test', model: 'gpt-4.1-mini' });
    const { events, error } = await collect(adapter.stream({ prompt: 'hi' }));

    expect(events).toEqual([{ type: 'content_delta', delta: 'before' }]);
    expect(error).toMatchObject({ name: 'ProviderAPIError', retryable: false });
  });
});
