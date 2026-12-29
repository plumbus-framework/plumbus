import { assert, describe, expect, it, vi } from 'vitest';
import { FlowStepAbandonedError } from '../../errors/index.js';
import { createInMemoryQueue } from '../../events/queue.js';
import { flowStepEventType } from '../flow-queue.js';
import { createFlowStepConsumer, type FlowStepConsumerConfig } from '../step-consumer.js';
import { FlowStatus } from '../state-machine.js';

describe('createFlowStepConsumer', () => {
  async function publishWake(executionId: string, engine: FlowStepConsumerConfig['engine']) {
    const queue = createInMemoryQueue();
    const consumer = createFlowStepConsumer({
      flowsQueue: queue,
      engine,
      buildContext: () =>
        ({
          auth: { userId: 'system', roles: [], scopes: [], provider: 'test' },
        }) as never,
    });

    consumer.start();
    await queue.publish({
      id: executionId,
      eventType: flowStepEventType(executionId),
      version: '1',
      occurredAt: new Date(),
      actor: 'system',
      correlationId: executionId,
      payload: { executionId },
    });

    await queue.close();
  }

  function captureQueue() {
    let handler: ((envelope: { eventType: string }) => Promise<void>) | undefined;
    const queue = {
      publish: vi.fn(),
      subscribe: vi.fn((h: typeof handler) => {
        handler = h;
        return () => {};
      }),
      close: vi.fn(),
    } as never;
    function deliver(id: string) {
      assert.isDefined(handler);
      return handler({ eventType: flowStepEventType(id) });
    }
    return { queue, deliver };
  }

  it('calls claimExecution before runNext', async () => {
    const executionId = 'exec-123';
    const claimExecution = vi
      .fn()
      .mockResolvedValue({ id: executionId, flowName: 'f', status: 'running' });
    const runNext = vi
      .fn()
      .mockResolvedValue({ id: executionId, flowName: 'f', status: FlowStatus.Completed });
    const engine = {
      claimExecution,
      runNext,
      markFailedFromRunner: vi.fn(),
    } as never;

    await publishWake(executionId, engine);

    expect(claimExecution).toHaveBeenCalledWith(executionId);
    expect(runNext).toHaveBeenCalledOnce();
    expect(claimExecution).toHaveBeenCalledBefore(runNext);
  });

  it('does not runNext when claimExecution returns undefined', async () => {
    const executionId = 'exec-locked';
    const claimExecution = vi.fn().mockResolvedValue(undefined);
    const runNext = vi.fn();
    const engine = {
      claimExecution,
      runNext,
      markFailedFromRunner: vi.fn(),
    } as never;

    await publishWake(executionId, engine);

    expect(claimExecution).toHaveBeenCalledWith(executionId);
    expect(runNext).not.toHaveBeenCalled();
  });

  it('does not acknowledge a wake whose step was abandoned at shutdown, and tracks it in flight', async () => {
    const executionId = 'exec-abandoned';
    let reject!: (err: Error) => void;
    const runNext = vi.fn(
      () =>
        new Promise((_resolve, rej) => {
          reject = rej;
        }),
    );
    const markFailedFromRunner = vi.fn();
    const engine = {
      claimExecution: vi.fn().mockResolvedValue({ id: executionId, leaseToken: 'tok' }),
      runNext,
      markFailedFromRunner,
    } as never;
    const { queue, deliver } = captureQueue();
    const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
    const consumer = createFlowStepConsumer({
      flowsQueue: queue,
      engine,
      logger,
      buildContext: () => ({}) as never,
    });
    consumer.start();
    const delivered = deliver(executionId);
    const outcome = delivered.then(
      () => 'acked',
      (err: unknown) => err,
    );
    await vi.waitFor(() => expect(runNext).toHaveBeenCalledOnce());
    expect(consumer.inFlight()).toHaveLength(1);

    reject(new FlowStepAbandonedError(executionId));
    // A rejected handler is not acknowledged by a durable queue (redelivered later).
    expect(await outcome).toBeInstanceOf(FlowStepAbandonedError);
    expect(markFailedFromRunner).not.toHaveBeenCalled();
    expect(logger.error).not.toHaveBeenCalled();
    await Promise.all(consumer.inFlight());
    expect(consumer.inFlight()).toHaveLength(0);
  });

  it('does not acknowledge a wake it could not claim because the worker is shutting down', async () => {
    const executionId = 'exec-paused';
    const runNext = vi.fn();
    const engine = {
      claimExecution: vi.fn().mockResolvedValue(undefined),
      runNext,
      claimsPaused: true,
    } as never;
    const { queue, deliver } = captureQueue();
    const consumer = createFlowStepConsumer({
      flowsQueue: queue,
      engine,
      buildContext: () => ({}) as never,
    });
    consumer.start();
    await expect(deliver(executionId)).rejects.toBeInstanceOf(FlowStepAbandonedError);
    expect(runNext).not.toHaveBeenCalled();
  });
});
