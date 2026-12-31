import { describe, expect, it, vi } from 'vitest';
import { FlowStepAbandonedError } from '../../errors/index.js';
import { createInMemoryQueue } from '../../events/queue.js';
import { flowStepEventType } from '../flow-queue.js';
import { FlowStatus } from '../state-machine.js';
import { createFlowStepConsumer } from '../step-consumer.js';

describe('createFlowStepConsumer', () => {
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
      id: 'wake-1',
      eventType: flowStepEventType(executionId),
      version: '1',
      occurredAt: new Date(),
      actor: 'system',
      correlationId: executionId,
      payload: { executionId },
    });

    await new Promise((r) => setTimeout(r, 50));
    await queue.close();

    expect(claimExecution).toHaveBeenCalledWith(executionId);
    expect(runNext).toHaveBeenCalled();
  });

  it('hands the execution back before the re-enqueued wake when maxStepsPerCycle is reached', async () => {
    const executionId = 'exec-max-steps';
    const releaseClaim = vi.fn();
    const onReenqueue = vi.fn(async () => {});
    const engine = {
      claimExecution: vi.fn().mockResolvedValue({
        id: executionId,
        flowName: 'f',
        status: 'running',
        leaseToken: 'tok-cap',
      }),
      runNext: vi
        .fn()
        .mockResolvedValue({ id: executionId, flowName: 'f', status: FlowStatus.Running }),
      markFailedFromRunner: vi.fn(),
      releaseClaim,
    } as never;

    let handler: ((envelope: { eventType: string }) => Promise<void>) | undefined;
    const queue = {
      publish: vi.fn(),
      subscribe: vi.fn((h: typeof handler) => {
        handler = h;
        return () => {};
      }),
      close: vi.fn(),
    } as never;

    const consumer = createFlowStepConsumer({
      flowsQueue: queue,
      engine,
      onReenqueue,
      maxStepsPerCycle: 2,
      buildContext: () => ({}) as never,
    });
    consumer.start();
    await handler?.({ eventType: flowStepEventType(executionId) });

    expect(onReenqueue).toHaveBeenCalledWith(executionId);
    expect(releaseClaim).toHaveBeenCalledWith(executionId, 'tok-cap');
    // The wake can only claim an execution whose lease was given up first.
    expect(releaseClaim.mock.invocationCallOrder[0]).toBeLessThan(
      onReenqueue.mock.invocationCallOrder[0] ?? 0,
    );
  });

  it('fails the claimed execution when buildContext() throws after claimExecution succeeds', async () => {
    const executionId = 'exec-ctx-throw';
    const releaseClaim = vi.fn();
    const markFailedFromRunner = vi.fn();
    const engine = {
      claimExecution: vi.fn().mockResolvedValue({
        id: executionId,
        flowName: 'f',
        status: 'running',
        leaseToken: 'tok-ctx-err',
      }),
      runNext: vi.fn(),
      markFailedFromRunner,
      releaseClaim,
    } as never;

    let handler: ((envelope: { eventType: string }) => Promise<void>) | undefined;
    const queue = {
      publish: vi.fn(),
      subscribe: vi.fn((h: typeof handler) => {
        handler = h;
        return () => {};
      }),
      close: vi.fn(),
    } as never;

    const consumer = createFlowStepConsumer({
      flowsQueue: queue,
      engine,
      buildContext: () => {
        throw new Error('context build failed');
      },
    });
    consumer.start();
    await handler?.({ eventType: flowStepEventType(executionId) });

    expect(markFailedFromRunner).toHaveBeenCalledWith(
      executionId,
      expect.any(Error),
      'tok-ctx-err',
    );
    // Not handed back as runnable: `markFailedFromRunner` finalized it and forgot the claim.
    expect(releaseClaim).not.toHaveBeenCalled();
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
      id: 'wake-2',
      eventType: flowStepEventType(executionId),
      version: '1',
      occurredAt: new Date(),
      actor: 'system',
      correlationId: executionId,
      payload: { executionId },
    });

    await new Promise((r) => setTimeout(r, 50));
    await queue.close();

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
    let handler: ((envelope: { eventType: string }) => Promise<void>) | undefined;
    const queue = {
      publish: vi.fn(),
      subscribe: vi.fn((h: typeof handler) => {
        handler = h;
        return () => {};
      }),
      close: vi.fn(),
    } as never;
    const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
    const consumer = createFlowStepConsumer({
      flowsQueue: queue,
      engine,
      logger,
      buildContext: () => ({}) as never,
    });
    consumer.start();
    const delivered = handler?.({ eventType: flowStepEventType(executionId) });
    const outcome = delivered?.then(
      () => 'acked',
      (err: unknown) => err,
    );
    await new Promise((r) => setTimeout(r, 5));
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
    let handler: ((envelope: { eventType: string }) => Promise<void>) | undefined;
    const queue = {
      publish: vi.fn(),
      subscribe: vi.fn((h: typeof handler) => {
        handler = h;
        return () => {};
      }),
      close: vi.fn(),
    } as never;
    const consumer = createFlowStepConsumer({
      flowsQueue: queue,
      engine,
      buildContext: () => ({}) as never,
    });
    consumer.start();
    await expect(handler?.({ eventType: flowStepEventType(executionId) })).rejects.toBeInstanceOf(
      FlowStepAbandonedError,
    );
    expect(runNext).not.toHaveBeenCalled();
  });
});
