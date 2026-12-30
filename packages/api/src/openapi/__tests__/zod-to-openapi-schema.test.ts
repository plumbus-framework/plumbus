import { zodToJsonSchemaObject } from '@plumbus/core';
import { z } from '@plumbus/core/zod';
import { describe, expect, it } from 'vitest';
import { buildPathParameters, buildRequestBodySchema } from '../schema-params.js';
import { zodToOpenApiSchema } from '../zod-to-openapi-schema.js';

describe('zodToOpenApiSchema', () => {
  it('handles many optional fields without Anthropic limits', () => {
    const fields: Record<string, z.ZodOptional<z.ZodString>> = {};
    for (let i = 0; i < 30; i++) {
      fields[`field${i}`] = z.string().optional();
    }
    const schema = z.object(fields);
    expect(() => zodToOpenApiSchema(schema)).not.toThrow();
    const json = zodToOpenApiSchema(schema);
    expect(json.type).toBe('object');
    expect(Object.keys((json.properties ?? {}) as object).length).toBe(30);
  });

  it('preserves string constraints', () => {
    const schema = z.object({
      code: z
        .string()
        .min(3)
        .max(10)
        .regex(/^[a-z]+$/),
      email: z.string().email(),
    });
    const json = zodToOpenApiSchema(schema);
    const props = json.properties as Record<string, Record<string, unknown>>;
    expect(props.code.minLength).toBe(3);
    expect(props.code.maxLength).toBe(10);
    expect(props.code.pattern).toBe('^[a-z]+$');
    expect(props.email.format).toBe('email');
  });

  it('preserves numeric constraints', () => {
    const schema = z.object({ limit: z.number().int().min(1).max(100) });
    const json = zodToOpenApiSchema(schema);
    const limit = (json.properties as Record<string, Record<string, unknown>>).limit;
    expect(limit.type).toBe('integer');
    expect(limit.minimum).toBe(1);
    expect(limit.maximum).toBe(100);
  });

  it('reads computed defaults and changed shapes live', () => {
    let counter = 0;
    const fnDefaultSchema = z.object({
      seq: z.number().default(() => ++counter),
    });
    const d1 = zodToOpenApiSchema(fnDefaultSchema);
    const d2 = zodToOpenApiSchema(fnDefaultSchema);
    const d1Seq = (d1.properties as Record<string, { default?: number }>).seq?.default;
    const d2Seq = (d2.properties as Record<string, { default?: number }>).seq?.default;
    expect(typeof d1Seq).toBe('number');
    expect(typeof d2Seq).toBe('number');
    expect(d2Seq).not.toBe(d1Seq);

    const changing = z.object({ a: z.string() });
    expect(Object.keys(zodToOpenApiSchema(changing).properties as object)).toEqual(['a']);
    (changing._zod.def.shape as Record<string, z.ZodType>).b = z.number();
    expect(Object.keys(zodToOpenApiSchema(changing).properties as object)).toEqual(['a', 'b']);
  });

  it('gives path parameters and request body disjoint views of one conversion', () => {
    const routeInput = z.object({
      id: z.string().uuid(),
      amount: z.number().int().min(1),
    });
    const converted = zodToOpenApiSchema(routeInput);
    const pathParams = buildPathParameters(routeInput, '/orders/{id}', ['id'], converted);
    const bodySchema = buildRequestBodySchema(routeInput, '/orders/{id}', ['id'], converted);
    expect(pathParams).toEqual([
      { in: 'path', name: 'id', required: true, schema: { type: 'string', format: 'uuid' } },
    ]);
    expect(bodySchema).toEqual({
      type: 'object',
      properties: { amount: { type: 'integer', minimum: 1 } },
      required: ['amount'],
    });
    expect(converted).toEqual(zodToJsonSchemaObject(routeInput, 'openapi-3.0'));
  });
});
