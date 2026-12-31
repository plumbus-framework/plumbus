import type { RetryPolicy } from '../config/index.js';
import type { z } from 'zod';
import type { BackoffStrategy, FlowStepType } from './enums.js';
import type { RegisteredCapabilityName, RegisteredEventName } from './registry.js';

// ── Flow Steps ──
export interface BaseFlowStep {
  name: string;
}

export interface CapabilityStep extends BaseFlowStep {
  type: typeof FlowStepType.Capability;
  capability?: RegisteredCapabilityName;
  input?: Record<string, unknown>;
}

export interface ConditionalStep extends BaseFlowStep {
  type: typeof FlowStepType.Conditional;
  if: string;
  then: string;
  else?: string;
}

export interface WaitStep extends BaseFlowStep {
  type: typeof FlowStepType.Wait;
  event: RegisteredEventName;
}

export interface DelayStep extends BaseFlowStep {
  type: typeof FlowStepType.Delay;
  duration: string;
}

export interface ParallelStep extends BaseFlowStep {
  type: typeof FlowStepType.Parallel;
  branches: string[];
}

export interface EventEmitStep extends BaseFlowStep {
  type: typeof FlowStepType.EventEmit;
  event: RegisteredEventName;
}

export type FlowStep =
  | CapabilityStep
  | ConditionalStep
  | WaitStep
  | DelayStep
  | ParallelStep
  | EventEmitStep;

// ── Flow Retry Policy ──
export interface FlowRetryPolicy extends RetryPolicy {
  /** @deprecated Legacy retry count, excluding the first call. Use maxAttempts. */
  attempts?: number;
  backoff?: BackoffStrategy;
}

// ── Flow Trigger ──
export interface FlowTrigger {
  event: RegisteredEventName;
}

// ── Flow Schedule ──
export const ScheduleCatchUpPolicy = {
  Skip: 'skip',
  CatchUp: 'catch-up',
} as const;
export type ScheduleCatchUpPolicy =
  (typeof ScheduleCatchUpPolicy)[keyof typeof ScheduleCatchUpPolicy];

export interface FlowSchedule {
  cron: string;
  timezone?: string;
  firstRun?: 'immediate' | 'next';
  overlap?: 'allow' | 'skip';
  /**
   * What to do with ticks missed while no scheduler ran. `skip` (default) starts one run for
   * all of them. `catch-up` starts one per missed tick, at most `maxCatchUp` (default 3) per
   * poll, and drops the rest unless `preserveBacklog` is set.
   */
  catchUpPolicy?: ScheduleCatchUpPolicy;
  /**
   * Never drop a missed tick; needs `catchUpPolicy: 'catch-up'`. `maxCatchUp` becomes the
   * batch size: each poll starts up to that many, oldest first, and the next missed tick stays
   * due. With `overlap: 'skip'` the runs start one at a time, each after the one before ended.
   */
  preserveBacklog?: boolean;
  /**
   * Last moment (inclusive) a tick may be scheduled for; the schedule is finished after it. A
   * `Date`, or an ISO 8601 date-time with an offset such as `2027-01-31T23:59:59Z`.
   */
  until?: string | Date;
}

// ── Flow Definition ──
export interface FlowDefinition<
  TInput extends z.ZodTypeAny = z.ZodTypeAny,
  TState extends z.ZodTypeAny = z.ZodTypeAny,
> {
  name: string;
  domain: string;
  description?: string;
  tags?: string[];

  input: TInput;
  state?: TState;
  steps: FlowStep[];

  trigger?: FlowTrigger;
  schedule?: FlowSchedule;
  retry?: FlowRetryPolicy;
  /**
   * Commit a step's database transaction only if this worker still owns the step then: a worker
   * that stalled past its lease and woke up after another took over commits nothing. Covers
   * steps whose capability runs in a transaction (actions without AI or external effects), and
   * refuses such a step when it has none. Other steps save with `withFlowLease(ctx, db, …)`.
   * Default `false`.
   */
  fenceWrites?: boolean;
}
