import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  MAX_OUTBOUND_BUFFER_BYTES,
  OUTBOUND_DATA_HEADROOM_BYTES,
  UNTRACKED_SOCKET_DRAIN_BYTES_PER_SECOND,
  WebSocketTransportProvider,
  WS_CLOSE_CLIENT_NOT_READING,
} from '../websocket-transport.js';

describe('websocket transport protocol', () => {
  it('publishes binary audio and JSON control events on the same socket', async () => {
    const sent: Array<{ binary: boolean; payload: string | Uint8Array }> = [];
    const transport = new WebSocketTransportProvider({ provider: 'websocket', mode: 'pushToTalk' });
    const socket = {
      on() {},
      send(payload: string | Uint8Array, options?: { binary?: boolean }) {
        sent.push({ binary: Boolean(options?.binary), payload });
      },
      close() {},
    };

    transport.attachSocket({
      socket,
      onAudio: async () => {},
      onControl: async () => {},
    });

    transport.publishAudio(Uint8Array.from([1, 2, 3]));
    transport.sendData({ type: 'agent.state', state: 'Idle' });

    expect(sent).toEqual([
      { binary: true, payload: Uint8Array.from([1, 2, 3]) },
      { binary: false, payload: JSON.stringify({ type: 'agent.state', state: 'Idle' }) },
    ]);
  });

  it('mints websocket sessions with same-socket metadata', async () => {
    const transport = new WebSocketTransportProvider({ provider: 'websocket', mode: 'pushToTalk' });
    const session = await transport.mintSession({ voiceName: 'demo', userId: 'user-1' });
    expect(session.transport).toBe('websocket');
    expect(session.metadata).toMatchObject({ events: 'same-socket' });
  });
});

it('bounds frame sizes and pending audio before invoking callbacks', async () => {
  for (const [size, count] of [
    [65537, 1],
    [65536, 5],
    [16385, 1],
  ]) {
    let onMessage: ((raw: Buffer, binary: boolean) => void) | undefined;
    const close = vi.fn();
    const onAudio = vi.fn(async () => {});
    const onControl = vi.fn(async () => {});
    const transport = new WebSocketTransportProvider({ provider: 'websocket' });
    transport.attachSocket({
      socket: {
        on(event, listener) {
          if (event === 'message') onMessage = listener;
        },
        close,
        send() {},
      },
      onAudio,
      onControl,
    });
    for (let i = 0; i < (count ?? 0); i++) onMessage?.(Buffer.alloc(size ?? 0), size !== 16385);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(close).toHaveBeenCalledWith(1009, expect.any(String));
    expect(onAudio).not.toHaveBeenCalled();
    expect(onControl).not.toHaveBeenCalled();
  }
});

it('delivers each accepted frame once and serializes callbacks', async () => {
  let onMessage: ((raw: Buffer, binary: boolean) => void) | undefined;
  const seen: number[] = [];
  const transport = new WebSocketTransportProvider({ provider: 'websocket' });
  transport.attachSocket({
    socket: {
      on(event, listener) {
        if (event === 'message') onMessage = listener;
      },
      close() {},
      send() {},
    },
    onAudio: async (audio) => {
      seen.push(audio[0] ?? 0);
      await new Promise((resolve) => setTimeout(resolve, 1));
      seen.push(0);
    },
  });
  onMessage?.(Buffer.from([1]), true);
  onMessage?.(Buffer.from([2]), true);
  await vi.waitFor(() => expect(seen).toEqual([1, 0, 2, 0]));
});

it('delivers zero-copy Uint8Array views preserving exact slice bounds for pooled Buffer slices', async () => {
  let onMessage: ((raw: Buffer, binary: boolean) => void) | undefined;
  let received: Uint8Array | undefined;
  const transport = new WebSocketTransportProvider({ provider: 'websocket' });
  transport.attachSocket({
    socket: {
      on(event, listener) {
        if (event === 'message') onMessage = listener;
      },
      close() {},
      send() {},
    },
    onAudio: (audio) => {
      received = audio;
    },
  });

  const backing = Buffer.from([0xff, 0xff, 0xff, 10, 20, 30, 40, 50, 60, 0xee]);
  const slice = backing.subarray(3, 9);
  onMessage?.(slice, true);

  await vi.waitFor(() => expect(received).toBeDefined());
  expect(received).toEqual(Uint8Array.from([10, 20, 30, 40, 50, 60]));
  expect(received?.buffer).toBe(slice.buffer);
  expect(received?.byteOffset).toBe(slice.byteOffset);
  expect(received?.byteLength).toBe(slice.byteLength);
});

it('delivers outbound TTS frames up to 8 MiB bufferedAmount and drops past the bound', () => {
  const send = vi.fn();
  let bufferedAmount = 2 * 1024 * 1024;
  const transport = new WebSocketTransportProvider({ provider: 'websocket' });
  transport.attachSocket({
    socket: {
      readyState: 1,
      get bufferedAmount() {
        return bufferedAmount;
      },
      on() {},
      close() {},
      send,
    },
  });

  transport.publishAudio(Uint8Array.from([1, 2, 3]));
  expect(send).toHaveBeenCalledTimes(1);

  bufferedAmount = 8 * 1024 * 1024 + 1;
  transport.publishAudio(Uint8Array.from([4, 5, 6]));
  expect(send).toHaveBeenCalledTimes(1);
});

describe('outbound buffering bounds', () => {
  function attached(initialBuffered = 0) {
    const send = vi.fn();
    const close = vi.fn();
    const state = { bufferedAmount: initialBuffered };
    const transport = new WebSocketTransportProvider({ provider: 'websocket' });
    transport.attachSocket({
      socket: {
        readyState: 1,
        get bufferedAmount() {
          return state.bufferedAmount;
        },
        on() {},
        close,
        send,
      },
    });
    return { transport, send, close, state };
  }

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('delivers outbound TTS frames up to 8 MiB bufferedAmount and drops past the bound', () => {
    const { transport, send, state } = attached(2 * 1024 * 1024);
    transport.publishAudio(Uint8Array.from([1, 2, 3]));
    expect(send).toHaveBeenCalledTimes(1);

    state.bufferedAmount = 8 * 1024 * 1024 + 1;
    transport.publishAudio(Uint8Array.from([4, 5, 6]));
    expect(send).toHaveBeenCalledTimes(1);
  });

  it('counts the outgoing frame: exactly 8 MiB after the send is allowed, one byte more is dropped', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { transport, send, state } = attached(MAX_OUTBOUND_BUFFER_BYTES - 4);
    transport.publishAudio(new Uint8Array(4));
    expect(send).toHaveBeenCalledTimes(1);

    state.bufferedAmount = MAX_OUTBOUND_BUFFER_BYTES - 3;
    transport.publishAudio(new Uint8Array(4));
    expect(send).toHaveBeenCalledTimes(1);
    expect(transport.outboundDrops).toEqual({ audioFrames: 1, audioBytes: 4, dataMessages: 0 });
    // Backpressure warns once per socket, not per frame.
    transport.publishAudio(new Uint8Array(4));
    expect(warn).toHaveBeenCalledTimes(1);
    expect(transport.outboundDrops.audioFrames).toBe(2);
  });

  it('sends a frame larger than the bound when nothing is buffered (0.6.3 behaviour), drops it on a busy buffer', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { transport, send, close, state } = attached(0);
    transport.publishAudio(new Uint8Array(MAX_OUTBOUND_BUFFER_BYTES + 1));
    expect(send).toHaveBeenCalledTimes(1);
    expect(close).not.toHaveBeenCalled();

    state.bufferedAmount = 1;
    expect(() =>
      transport.publishAudio(new Uint8Array(MAX_OUTBOUND_BUFFER_BYTES + 1)),
    ).not.toThrow();
    expect(send).toHaveBeenCalledTimes(1);
    expect(transport.outboundDrops).toMatchObject({
      audioFrames: 1,
      audioBytes: MAX_OUTBOUND_BUFFER_BYTES + 1,
    });
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('not keeping up'));
    transport.publishAudio(new Uint8Array(10));
    expect(send).toHaveBeenCalledTimes(2);
  });

  it('calls a socket without bufferedAmount or a send callback exactly as 0.6.3 did', () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const send = vi.fn();
    const transport = new WebSocketTransportProvider({ provider: 'websocket' });
    transport.attachSocket({ socket: { on() {}, close() {}, send } });
    transport.publishAudio(Uint8Array.from([1, 2]));
    transport.sendData({ type: 'turn.end' });
    expect(send.mock.calls).toEqual([
      [Uint8Array.from([1, 2]), { binary: true }],
      [JSON.stringify({ type: 'turn.end' })],
    ]);
  });

  it('bounds a callback-less socket without bufferedAmount by the time-based estimate', () => {
    vi.useFakeTimers();
    try {
      vi.spyOn(console, 'warn').mockImplementation(() => {});
      const send = vi.fn();
      const close = vi.fn();
      const transport = new WebSocketTransportProvider({ provider: 'websocket' });
      transport.attachSocket({ socket: { readyState: 1, on() {}, close, send } });
      transport.publishAudio(new Uint8Array(MAX_OUTBOUND_BUFFER_BYTES));
      transport.publishAudio(new Uint8Array(1));
      expect(send).toHaveBeenCalledTimes(1);
      vi.advanceTimersByTime(1000);
      transport.publishAudio(new Uint8Array(UNTRACKED_SOCKET_DRAIN_BYTES_PER_SECOND));
      expect(send).toHaveBeenCalledTimes(2);
      // A client that never reads: data past bound + headroom closes the socket.
      transport.sendData({ text: 'x'.repeat(OUTBOUND_DATA_HEADROOM_BYTES) });
      expect(close).toHaveBeenCalledWith(WS_CLOSE_CLIENT_NOT_READING, expect.any(String));
      for (const call of send.mock.calls) expect(call.length).toBeLessThanOrEqual(2);
    } finally {
      vi.useRealTimers();
    }
  });

  describe('socket without bufferedAmount', () => {
    afterEach(() => {
      vi.useRealTimers();
    });

    function untracked() {
      const callbacks: Array<(error?: Error) => void> = [];
      const send = vi.fn();
      const close = vi.fn();
      const transport = new WebSocketTransportProvider({ provider: 'websocket' });
      transport.attachSocket({
        socket: {
          readyState: 1,
          on() {},
          close,
          // Declares the callback parameter, like `ws`: the transport passes one.
          send(payload: string | Uint8Array, options?: unknown, cb?: (error?: Error) => void) {
            send(payload, options, cb);
            if (cb) callbacks.push(cb);
          },
        },
      });
      return { transport, send, close, callbacks };
    }

    it('counts unacknowledged sends cumulatively and drops audio past the bound', () => {
      vi.useFakeTimers();
      vi.spyOn(console, 'warn').mockImplementation(() => {});
      const { transport, send } = untracked();
      const frame = MAX_OUTBOUND_BUFFER_BYTES / 4;
      for (let i = 0; i < 4; i++) transport.publishAudio(new Uint8Array(frame));
      expect(send).toHaveBeenCalledTimes(4);
      // Same instant, nothing acknowledged: the fifth frame would exceed 8 MiB.
      transport.publishAudio(new Uint8Array(1));
      expect(send).toHaveBeenCalledTimes(4);
      expect(transport.outboundDrops).toMatchObject({ audioFrames: 1, audioBytes: 1 });
    });

    it('releases bytes when the socket acknowledges the send and then stops time-based draining', () => {
      vi.useFakeTimers();
      vi.spyOn(console, 'warn').mockImplementation(() => {});
      const { transport, send, callbacks } = untracked();
      transport.publishAudio(new Uint8Array(MAX_OUTBOUND_BUFFER_BYTES));
      transport.publishAudio(new Uint8Array(1));
      expect(send).toHaveBeenCalledTimes(1);

      callbacks[0]?.();
      callbacks[0]?.(); // a duplicate callback must not release bytes twice
      transport.publishAudio(new Uint8Array(MAX_OUTBOUND_BUFFER_BYTES));
      expect(send).toHaveBeenCalledTimes(2);

      // Once callbacks are seen, only acknowledgements free space: time does not.
      vi.advanceTimersByTime(60_000);
      transport.publishAudio(new Uint8Array(1));
      expect(send).toHaveBeenCalledTimes(2);
      callbacks[1]?.();
      transport.publishAudio(new Uint8Array(1));
      expect(send).toHaveBeenCalledTimes(3);
    });

    it('drains at a fixed rate for a socket that never calls back', () => {
      vi.useFakeTimers();
      vi.spyOn(console, 'warn').mockImplementation(() => {});
      const { transport, send } = untracked();
      transport.publishAudio(new Uint8Array(MAX_OUTBOUND_BUFFER_BYTES));
      transport.publishAudio(new Uint8Array(UNTRACKED_SOCKET_DRAIN_BYTES_PER_SECOND));
      expect(send).toHaveBeenCalledTimes(1);
      vi.advanceTimersByTime(999);
      transport.publishAudio(new Uint8Array(UNTRACKED_SOCKET_DRAIN_BYTES_PER_SECOND));
      expect(send).toHaveBeenCalledTimes(1);
      vi.advanceTimersByTime(1);
      transport.publishAudio(new Uint8Array(UNTRACKED_SOCKET_DRAIN_BYTES_PER_SECOND));
      expect(send).toHaveBeenCalledTimes(2);
    });

    it('closes with 1013 when self-tracked bytes leave no room for data', () => {
      vi.useFakeTimers();
      vi.spyOn(console, 'warn').mockImplementation(() => {});
      const { transport, send, close } = untracked();
      transport.publishAudio(new Uint8Array(MAX_OUTBOUND_BUFFER_BYTES));
      const chunk = { text: 'x'.repeat(256 * 1024 - 20) };
      for (let i = 0; i < 4; i++) transport.sendData(chunk);
      expect(send).toHaveBeenCalledTimes(5);
      expect(close).not.toHaveBeenCalled();
      transport.sendData(chunk);
      expect(close).toHaveBeenCalledWith(WS_CLOSE_CLIENT_NOT_READING, expect.any(String));
      expect(send).toHaveBeenCalledTimes(5);
    });

    it('ignores acknowledgements from a socket that was replaced', () => {
      vi.useFakeTimers();
      vi.spyOn(console, 'warn').mockImplementation(() => {});
      const first = untracked();
      first.transport.publishAudio(new Uint8Array(16));
      const callbacks: Array<() => void> = [];
      const send = vi.fn();
      first.transport.attachSocket({
        socket: {
          readyState: 1,
          on() {},
          close() {},
          send(payload: string | Uint8Array, options?: unknown, cb?: () => void) {
            send(payload, options, cb);
            if (cb) callbacks.push(cb);
          },
        },
      });
      first.transport.publishAudio(new Uint8Array(MAX_OUTBOUND_BUFFER_BYTES));
      first.callbacks[0]?.();
      first.transport.publishAudio(new Uint8Array(1));
      expect(send).toHaveBeenCalledTimes(1);
    });
  });

  it('sends data within the headroom above the audio bound', () => {
    const { transport, send, close, state } = attached(MAX_OUTBOUND_BUFFER_BYTES);
    transport.publishAudio(new Uint8Array(1));
    expect(send).not.toHaveBeenCalled();
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    transport.sendData({ type: 'transcript', text: 'hello' });
    expect(send).toHaveBeenCalledWith(JSON.stringify({ type: 'transcript', text: 'hello' }));

    // Exactly at bound + headroom after the send: allowed.
    const message = JSON.stringify({ t: 'x' });
    state.bufferedAmount =
      MAX_OUTBOUND_BUFFER_BYTES + OUTBOUND_DATA_HEADROOM_BYTES - Buffer.byteLength(message);
    transport.sendData({ t: 'x' });
    expect(send).toHaveBeenCalledTimes(2);
    expect(close).not.toHaveBeenCalled();
  });

  it('closes with 1013 when the client stopped reading and data no longer fits', () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { transport, send, close, state } = attached(0);
    state.bufferedAmount = MAX_OUTBOUND_BUFFER_BYTES + OUTBOUND_DATA_HEADROOM_BYTES;
    transport.sendData({ type: 'turn.end' });
    expect(send).not.toHaveBeenCalled();
    expect(close).toHaveBeenCalledWith(WS_CLOSE_CLIENT_NOT_READING, expect.any(String));
    expect(transport.outboundDrops.dataMessages).toBe(1);
    // Detached: later sends are no-ops instead of buffering more.
    transport.sendData({ type: 'again' });
    transport.publishAudio(new Uint8Array(1));
    expect(send).not.toHaveBeenCalled();
  });

  it('sends a large data message on a reading client: there is no per-message cap', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { transport, send, close, state } = attached(0);
    const big = { text: 'é'.repeat(OUTBOUND_DATA_HEADROOM_BYTES) }; // ~2 MiB of UTF-8
    transport.sendData(big);
    expect(send).toHaveBeenCalledWith(JSON.stringify(big));
    // Also on a moderately busy buffer, as long as bound + headroom holds.
    state.bufferedAmount = 4 * 1024 * 1024;
    transport.sendData(big);
    expect(send).toHaveBeenCalledTimes(2);
    expect(close).not.toHaveBeenCalled();
    expect(transport.outboundDrops.dataMessages).toBe(0);
    expect(warn).not.toHaveBeenCalled();
  });
});
