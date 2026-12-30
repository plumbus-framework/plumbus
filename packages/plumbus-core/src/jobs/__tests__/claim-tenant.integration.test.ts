import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startPostgres } from '../../flows/__tests__/postgres-fixture.js';
import { JobExecutionStatus } from '../schema.js';
import { createJobService, JobClaimResult } from '../service.js';

const STALE_MS = 30_000;
const capability = { domain: 'ops', name: 'sync' };

describe('job claims fenced on the message tenant', () => {
  let pg: Awaited<ReturnType<typeof startPostgres>>;
  beforeAll(async () => {
    pg = await startPostgres();
  }, 30_000);
  afterAll(async () => pg?.close(), 30_000);

  it.each([
    ['another tenant', 'tenant-a', 'tenant-b'],
    ['no tenant', 'tenant-a', null],
    ['a tenant, for a job without one', undefined, 'tenant-b'],
  ] as const)('a message of %s leaves the job queued', async (_label, owner, claimant) => {
    const jobs = createJobService(pg.db);
    const id = crypto.randomUUID();
    await jobs.create({
      id,
      capabilityDomain: capability.domain,
      capabilityName: capability.name,
      input: {},
      auth: { roles: [], scopes: [], provider: 'test', ...(owner ? { tenantId: owner } : {}) },
    });

    const refused = await jobs.claimForExecution(id, STALE_MS, {
      ...capability,
      tenantId: claimant,
    });
    expect(refused).toMatchObject({ result: JobClaimResult.Terminal, tenantMismatch: true });
    expect(await jobs.getById(id)).toMatchObject({
      status: JobExecutionStatus.Queued,
      startedAt: null,
    });

    const own = await jobs.claimForExecution(id, STALE_MS, {
      ...capability,
      tenantId: owner ?? null,
    });
    expect(own.result).toBe(JobClaimResult.Claimed);
    expect(own.record).toMatchObject({ id, status: JobExecutionStatus.Running });
  });
});
