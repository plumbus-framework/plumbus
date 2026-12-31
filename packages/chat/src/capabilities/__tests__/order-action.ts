import { type CapabilityContract, defineCapability } from '@plumbus/core';
import { z } from '@plumbus/core/zod';

const result = z.object({ ok: z.boolean() });

export function orderAction<Input extends z.ZodTypeAny>(
  config: Pick<CapabilityContract<Input, typeof result>, 'name' | 'input' | 'access'> &
    Partial<Pick<CapabilityContract<Input, typeof result>, 'effects' | 'handler'>>,
): CapabilityContract {
  // Keep handler input typed until the contract enters the heterogeneous test registry.
  return defineCapability<z.ZodTypeAny, typeof result>({
    kind: 'action',
    domain: 'orders',
    output: result,
    effects: { data: [], events: [], external: [], ai: false },
    handler: async () => ({ ok: true }),
    ...config,
  });
}
