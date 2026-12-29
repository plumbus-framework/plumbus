import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { defineFlow } from '../../define/index.js';
import { simulateFlow } from '../../testing/index.js';
import type { FlowStep } from '../../types/flow.js';
import { FlowRegistry } from '../index.js';

const config = { name: 'review', domain: 'test', input: z.object({}) };

describe('flow step validation', () => {
  it.each(['', '  ', 'first'])('rejects a blank or repeated step name %j', async (name) => {
    const steps: FlowStep[] = [
      { name: 'first', type: 'capability' },
      { name: 'middle', type: 'capability' },
      { name, type: 'capability' },
    ];
    const flow = { ...config, steps };
    expect(() => defineFlow(flow)).toThrow(/step name/i);
    expect(() => new FlowRegistry().register(flow)).toThrow(/step name/i);
    await expect(simulateFlow(flow, {})).rejects.toThrow(/step name/i);
  });

  it.each([
    { name: 'branch', type: 'wait', event: 'approved' },
    { name: 'branch', type: 'delay', duration: '1m' },
    { name: 'branch', type: 'conditional', if: 'true', then: 'send' },
    { name: 'branch', type: 'parallel', branches: ['send'] },
    { name: 'other', type: 'capability' },
  ] satisfies FlowStep[])('rejects missing or unsupported parallel targets before effects ($type)', async (target) => {
    const steps: FlowStep[] = [
      { name: 'fanout', type: 'parallel', branches: ['send', 'branch'] },
      { name: 'send', type: 'capability' },
      target,
    ];
    const flow = { ...config, steps };
    expect(() => defineFlow(flow)).toThrow(/fanout.*branch/);
    expect(() => new FlowRegistry().register(flow)).toThrow(/fanout.*branch/);
    const executeCapability = vi.fn();
    await expect(simulateFlow(flow, {}, { stepDeps: { executeCapability } })).rejects.toThrow(
      /fanout.*branch/,
    );
    expect(executeCapability).not.toHaveBeenCalled();
  });
});
