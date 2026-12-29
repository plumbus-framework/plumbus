import type { CapabilityContract, ExecutionContext } from '@plumbus/core';
import { createTestContext } from '@plumbus/core/testing';

// Accept short capability names in tests that use portable tool names.
export function ctxWithCaps(
  caps: CapabilityContract[],
  options: Parameters<typeof createTestContext>[0] = {},
): ExecutionContext {
  const byName = new Map(caps.map((c) => [c.name, c]));
  const ctx = createTestContext({ ...options, capabilities: caps });
  return {
    ...ctx,
    __runtime: {
      ...ctx.__runtime,
      resolveCapability: (name: string) =>
        byName.get(name) ?? ctx.__runtime?.resolveCapability?.(name),
    },
  };
}
