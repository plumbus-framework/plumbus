import { describe, expect, it, vi } from 'vitest';
import type { FlowService } from '../../types/context.js';
import { runDeferredAction } from './deferred-dispatch-fixture.js';

describe('deferred flow dispatch inside transactional handlers', () => {
  it('returns the same flow id before and after commit', async () => {
    let startedId: string | undefined;

    const flows: FlowService = {
      start: vi.fn(async (_flowName, _input, opts) => {
        startedId = opts?.executionId;
        return { id: opts?.executionId ?? 'missing', flowName: 'child', status: 'created' };
      }),
      resume: vi.fn(),
      cancel: vi.fn(),
      status: vi.fn(),
      heartbeat: vi.fn(),
    };

    const result = await runDeferredAction('flowId', { flows }, async (ctx) => {
      const exec = await ctx.flows.start('child.flow', { id: '1' });
      expect(flows.start).not.toHaveBeenCalled();
      return { flowId: exec.id };
    });

    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.flowId).toBe(startedId);
      expect(flows.start).toHaveBeenCalledOnce();
    }
  });
});
