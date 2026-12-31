import { expectTypeOf } from 'vitest';
import { z } from 'zod';
import {
  defineCapability,
  defineEvent,
  defineFlow,
  definePrompt,
} from '../../../dist/define/index.js';
import type { ExecutionContext } from '../../../dist/types/context.js';

const input = z.object({ value: z.string().transform(Number) });
const output = z.object({ total: z.number() });
const name = 'total';
const domain = 'test';
const capability = defineCapability({
  name,
  domain,
  input,
  output,
  kind: 'query',
  effects: { data: [], events: [], external: [], ai: false },
  async handler(ctx, data) {
    expectTypeOf(ctx).toEqualTypeOf<ExecutionContext>();
    expectTypeOf(data).toEqualTypeOf<{ value: number }>();
    return { total: data.value };
  },
});

expectTypeOf(capability.handler).returns.resolves.toEqualTypeOf<{ total: number }>();
expectTypeOf(defineEvent({ name, payload: input }).payload).toEqualTypeOf<typeof input>();
const prompt = definePrompt({ name, input, output });
expectTypeOf(prompt.input).toEqualTypeOf<typeof input>();
expectTypeOf(prompt.output).toEqualTypeOf<typeof output>();
const flow = defineFlow({
  name,
  domain,
  input,
  state: output,
  steps: [{ name, type: 'capability' }],
});
expectTypeOf(flow.input).toEqualTypeOf<typeof input>();
expectTypeOf(flow.state).toEqualTypeOf<typeof output | undefined>();
