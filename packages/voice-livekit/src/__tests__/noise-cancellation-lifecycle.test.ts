import { AudioFrame } from '@livekit/rtc-node';
import { describe, expect, it, vi } from 'vitest';

const ortMocks = vi.hoisted(() => ({
  create: vi.fn(),
}));

const rnnoiseMocks = vi.hoisted(() => ({
  load: vi.fn(),
}));

vi.mock('onnxruntime-node', () => ({
  InferenceSession: {
    create: ortMocks.create,
  },
}));

vi.mock('@shiguredo/rnnoise-wasm', () => ({
  Rnnoise: {
    load: rnnoiseMocks.load,
  },
}));

describe('Noise-cancellation native resource lifecycle', () => {
  it('releases ONNX sessions on close() and when close() races with initialize()', async () => {
    const release1 = vi.fn(async () => {});
    const release2 = vi.fn(async () => {});
    ortMocks.create
      .mockResolvedValueOnce({ run: vi.fn(), release: release1 })
      .mockResolvedValueOnce({ run: vi.fn(), release: release2 });

    const { createDtlnFrameProcessor } = await import(
      '../noise-cancellation/oss/dtln-frame-processor.js'
    );
    const processor = createDtlnFrameProcessor({ modelDir: '/tmp/dtln-models' });
    await vi.waitFor(() => expect(ortMocks.create).toHaveBeenCalledTimes(2));

    processor.close();
    await vi.waitFor(() => {
      expect(release1).toHaveBeenCalledTimes(1);
      expect(release2).toHaveBeenCalledTimes(1);
    });

    // Now test close() called BEFORE InferenceSession.create resolves
    let resolveDeferred!: (session: {
      run: () => Promise<void>;
      release: () => Promise<void>;
    }) => void;
    const raceRelease = vi.fn(async () => {});
    ortMocks.create.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveDeferred = resolve;
        }),
    );

    const racingProcessor = createDtlnFrameProcessor({ modelDir: '/tmp/dtln-models' });
    await vi.waitFor(() => expect(ortMocks.create).toHaveBeenCalledTimes(3));
    racingProcessor.close();
    resolveDeferred({ run: async () => {}, release: raceRelease });

    await vi.waitFor(() => expect(raceRelease).toHaveBeenCalledTimes(1));
  });

  it('destroys or skips WASM DenoiseState when RnnoiseFrameProcessor.close() races with load()', async () => {
    const destroy = vi.fn();
    const createDenoiseState = vi.fn(() => ({ processFrame: vi.fn(), destroy }));
    let resolveLoad!: (factory: {
      frameSize: number;
      createDenoiseState: typeof createDenoiseState;
    }) => void;
    rnnoiseMocks.load.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveLoad = resolve;
        }),
    );

    const { createRnnoiseFrameProcessor } = await import(
      '../noise-cancellation/oss/rnnoise-frame-processor.js'
    );
    const processor = createRnnoiseFrameProcessor();
    await vi.waitFor(() => expect(rnnoiseMocks.load).toHaveBeenCalledTimes(1));
    processor.close();
    resolveLoad({ frameSize: 480, createDenoiseState });

    await new Promise((r) => setTimeout(r, 15));
    // Must not leave an undestroyed DenoiseState allocated after close()
    expect(createDenoiseState).toHaveBeenCalledTimes(0);
    expect(destroy).toHaveBeenCalledTimes(0);

    const active = createRnnoiseFrameProcessor();
    await vi.waitFor(() => expect(createDenoiseState).toHaveBeenCalledOnce());
    const mono = new Int16Array(480);
    mono.set([-32768, 32767]);
    expect(active.process(new AudioFrame(mono, 48000, 1, 480)).data).toEqual(mono);
    const stereo = new Int16Array(960);
    stereo.set([32767, 32767, -32768, 0]);
    const mixed = active.process(new AudioFrame(stereo, 48000, 2, 480));
    expect([...mixed.data.slice(0, 4)]).toEqual([32766, 32766, -16384, -16384]);
    active.close();
    expect(destroy).toHaveBeenCalledOnce();
  });
});
