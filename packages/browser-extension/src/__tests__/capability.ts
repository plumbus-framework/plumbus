import type { CapabilityContract } from '@plumbus/core';
import { z } from 'zod';

export function makeCap(overrides: Partial<CapabilityContract> = {}): CapabilityContract {
  return {
    name: 'listItems',
    kind: 'query',
    domain: 'items',
    input: z.object({}),
    output: z.object({ items: z.array(z.string()) }),
    effects: { data: [], events: [], external: [], ai: false },
    handler: async () => ({ items: [] }),
    ...overrides,
  } as CapabilityContract;
}
