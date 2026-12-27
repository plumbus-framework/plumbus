// An operator retries a failed tenant run while the failed attempt is still in its error hook,
// and the retry is claimed at once: by the same engine (another runner slot) or by another
// worker. The first attempt, when it finishes, must leave everything of the second alone.

import { sql } from 'drizzle-orm';
import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { defineFlow } from '../../define/index.js';
import { createDurableTestHarness, loadExecutionState } from '../../durable/index.js';
import { createSingleDataPlaneResolver } from '../../tenancy/index.js';
import type { ExecutionContext } from '../../types/context.js';
import { FlowStepType } from '../../types/enums.js';
import { retryDeadLetteredFlow } from '../dead-letter.js';
import { createFlowEngine } from '../engine.js';
import { FlowRegistry } from '../registry.js';

const auth = {
  userId: 'tester',
  roles: ['system'],
  scopes: [],
  provider: 'test',
  tenantId: 'tenant-a',
};
const ctx = { auth, data: {}, events: {}, flows: {}, ai: {} } as unknown as ExecutionContext;

function gate() {
  let open = () => {};
  const opened = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { open, opened };
}

describe('a retry claimed while the failed attempt is still in its error hook', () => {
  it.each([
    { failure: 'its step failed', claimedBy: 'the same engine' },
    { failure: 'its step failed', claimedBy: 'another worker' },
    { failure: 'its runner crashed', claimedBy: 'the same engine' },
    { failure: 'its runner crashed', claimedBy: 'another worker' },
  ])('runs to its end when $failure and $claimedBy took it', async ({ failure, claimedBy }) => {
    const harness = await createDurableTestHarness();
    const hook = gate();
    const second = gate();
    try {
      const registry = new FlowRegistry();
      registry.register(
        defineFlow({
          name: 'job',
          domain: 'testing',
          input: z.object({}),
          steps: [
            { name: 'first', type: FlowStepType.Capability, capability: 'testing.first' },
            { name: 'last', type: FlowStepType.Capability, capability: 'testing.last' },
          ],
        }),
      );
      const crashes = failure === 'its runner crashed';
      const ran: string[] = [];
      let hooks = 0;
      const engine = (workerId: string) =>
        createFlowEngine({
          db: harness.spineDb,
          registry,
          workerId,
          stepDeps: {
            async executeCapability(name) {
              ran.push(name);
              if (!crashes && ran.length === 1) return { success: false, error: 'broken' };
              if (name === 'testing.first') await second.opened;
              return { success: true, data: {} };
            },
            evaluateCondition: () => true,
          },
          onFlowError: async () => {
            hooks += 1;
            await hook.opened;
          },
          spineDispatch: {
            db: harness.spineDb,
            resolver: createSingleDataPlaneResolver(harness.tenantDb),
            coreSchema: harness.coreSchema,
          },
          flowCancelCheckIntervalMs: 20,
        });
      const one = engine('one');
      const { id } = await one.start('job', {}, auth);

      const [claim] = await one.claimNext(1);
      expect(claim?.id).toBe(id);
      const token = claim?.leaseToken ?? undefined;
      const firstAttempt = crashes
        ? one.markFailedFromRunner(id, new Error('crashed'), token)
        : one.runNext(id, ctx, token);
      await vi.waitFor(() => expect(hooks).toBe(1));

      await retryDeadLetteredFlow(
        harness.tenantDb,
        id,
        { actor: 'ops' },
        { spineDb: harness.spineDb, coreSchema: harness.coreSchema },
      );
      const two = claimedBy === 'the same engine' ? one : engine('two');
      const [retried] = await two.claimNext(1);
      expect(retried?.id).toBe(id);
      const retryToken = retried?.leaseToken ?? undefined;
      const before = ran.length;
      const secondAttempt = two.runNext(id, ctx, retryToken);
      await vi.waitFor(() => expect(ran.length).toBe(before + 1));

      hook.open();
      await firstAttempt;
      // The retry goes on: its state is open, its hint is still leased to it.
      expect(await loadExecutionState(harness.tenantDb, id, harness.coreSchema)).toMatchObject({
        terminal: false,
      });
      await new Promise((resolve) => setTimeout(resolve, 80));
      second.open();
      expect((await secondAttempt).status).toBe('running');
      expect((await two.runNext(id, ctx, retryToken)).status).toBe('completed');

      expect(await loadExecutionState(harness.tenantDb, id, harness.coreSchema)).toMatchObject({
        status: 'succeeded',
        terminal: true,
      });
      const open = await harness.spineDb.execute(
        sql`SELECT dispatch_id FROM opaque_dispatch WHERE delivery_state <> 'acknowledged'`,
      );
      expect([...open]).toEqual([]);
    } finally {
      hook.open();
      second.open();
      await harness.close();
    }
  }, 20_000);
});

describe('a worker that dies between a step and the dispatch of the next', () => {
  it('leaves a run another worker finishes', async () => {
    const harness = await createDurableTestHarness();
    try {
      const registry = new FlowRegistry();
      registry.register(
        defineFlow({
          name: 'job',
          domain: 'testing',
          input: z.object({}),
          steps: [
            { name: 'first', type: FlowStepType.Capability, capability: 'testing.first' },
            { name: 'last', type: FlowStepType.Capability, capability: 'testing.last' },
          ],
        }),
      );
      const ran: string[] = [];
      const engine = (workerId: string) =>
        createFlowEngine({
          db: harness.spineDb,
          registry,
          workerId,
          stepDeps: {
            async executeCapability(name) {
              ran.push(name);
              return { success: true, data: {} };
            },
            evaluateCondition: () => true,
          },
          spineDispatch: {
            db: harness.spineDb,
            resolver: createSingleDataPlaneResolver(harness.tenantDb),
            coreSchema: harness.coreSchema,
          },
        });
      const one = engine('one');
      const { id } = await one.start('job', {}, auth);
      const [claim] = await one.claimNext(1);

      // The worker dies where the next step's outbox row would be written.
      await harness.tenantDb.execute(sql`
        CREATE FUNCTION worker_dies() RETURNS trigger LANGUAGE plpgsql AS
        $$ BEGIN RAISE EXCEPTION 'worker died'; END $$
      `);
      await harness.tenantDb.execute(sql`
        CREATE TRIGGER worker_dies BEFORE INSERT ON core_plumbus.dispatch_outbox
        FOR EACH ROW EXECUTE FUNCTION worker_dies()
      `);
      await expect(one.runNext(id, ctx, claim?.leaseToken ?? undefined)).rejects.toThrow();
      await harness.tenantDb.execute(sql`DROP TRIGGER worker_dies ON core_plumbus.dispatch_outbox`);

      // Its leases run out.
      await harness.tenantDb.execute(
        sql`UPDATE flow_executions SET lease_expires_at = now() - interval '1 second'`,
      );
      await harness.spineDb.execute(
        sql`UPDATE opaque_dispatch SET lease_expires_at = now() - interval '1 second'`,
      );
      const two = engine('two');
      const [taken] = await two.claimNext(1);
      expect(taken?.id).toBe(id);
      expect((await two.runNext(id, ctx, taken?.leaseToken ?? undefined)).status).toBe('completed');
      expect(ran).toEqual(['testing.first', 'testing.last']);
      expect(await loadExecutionState(harness.tenantDb, id, harness.coreSchema)).toMatchObject({
        status: 'succeeded',
        terminal: true,
      });
    } finally {
      await harness.close();
    }
  }, 20_000);
});
