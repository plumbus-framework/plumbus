import { describe, expect, it, vi } from 'vitest';
import type { JobDispatchService } from '../../types/context.js';
import { runDeferredAction } from './deferred-dispatch-fixture.js';

describe('deferred job dispatch inside transactional handlers', () => {
  it('runs ctx.jobs.enqueue only after the transaction commits', async () => {
    let ranInsideTx = false;
    let enqueueAfterCommit = false;

    const jobs: JobDispatchService = {
      enqueue: vi.fn(async () => {
        if (ranInsideTx) {
          throw new Error('enqueue ran before commit');
        }
        enqueueAfterCommit = true;
        return 'job-123';
      }),
    };

    const result = await runDeferredAction('jobId', { jobs }, async (ctx) => {
      ranInsideTx = true;
      const jobId = await ctx.jobs.enqueue('jobs.process', { id: '1' });
      ranInsideTx = false;
      return { jobId };
    });

    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.jobId).toMatch(
        /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i,
      );
    }
    expect(enqueueAfterCommit).toBe(true);
    expect(jobs.enqueue).toHaveBeenCalledOnce();
    expect(jobs.enqueue).toHaveBeenCalledWith(
      'jobs.process',
      { id: '1' },
      expect.objectContaining({ jobId: expect.any(String) }),
    );
  });
});
