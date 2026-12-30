import { z } from '@plumbus/core/zod';
import { describe, expect, it } from 'vitest';
import { zodToJsonSchema } from 'zod-to-json-schema';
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

  it('matches direct zodToJsonSchema verbatim for dynamic, mutated, frozen, and custom schemas', () => {
    const asDirect = (s: z.ZodTypeAny) =>
      zodToJsonSchema(s, { $refStrategy: 'none', target: 'openApi3' }) as Record<string, unknown>;

    // Dynamic defaults, z.lazy(), z.late.object(), and mutated shapes always reflect live state.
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

    let shape: z.ZodRawShape = { a: z.string() };
    const lateSameSource = z.late.object(() => shape);
    expect(Object.keys((zodToOpenApiSchema(lateSameSource).properties ?? {}) as object)).toEqual([
      'a',
    ]);
    shape = { b: z.number() };
    expect(Object.keys((zodToOpenApiSchema(lateSameSource).properties ?? {}) as object)).toEqual([
      'b',
    ]);

    // Self-replacing accessor on shape returns string once, then number on next call.
    const selfReplacingShape: Record<string, z.ZodTypeAny> = {};
    Object.defineProperty(selfReplacingShape, 'x', {
      enumerable: true,
      configurable: true,
      get() {
        Object.defineProperty(selfReplacingShape, 'x', {
          value: z.number(),
          enumerable: true,
          configurable: true,
          writable: true,
        });
        return z.string();
      },
    });
    const selfReplacingSchema = z.object(selfReplacingShape);
    expect(
      (zodToOpenApiSchema(selfReplacingSchema).properties as Record<string, { type?: string }>).x
        ?.type,
    ).toBe('string');
    expect(
      (zodToOpenApiSchema(selfReplacingSchema).properties as Record<string, { type?: string }>).x
        ?.type,
    ).toBe('number');

    // Frozen field with alternating bound custom isOptional executes once per call.
    let altCalls = 0;
    const frozenAltField = z.string();
    function isOptional() {
      altCalls += 1;
      return altCalls % 2 === 0;
    }
    (frozenAltField as unknown as { isOptional: () => boolean }).isOptional =
      isOptional.bind(frozenAltField);
    Object.freeze(frozenAltField);
    const frozenAltSchema = z.object({ a: frozenAltField });
    expect(zodToOpenApiSchema(frozenAltSchema).required).toEqual(['a']);
    expect(altCalls).toBe(1);
    expect(zodToOpenApiSchema(frozenAltSchema).required).toBeUndefined();
    expect(altCalls).toBe(2);
    expect(zodToOpenApiSchema(frozenAltSchema).required).toEqual(['a']);
    expect(altCalls).toBe(3);

    // Pre-converted input shared between path parameters and request body emits disjoint views.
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
    expect(zodToOpenApiSchema(routeInput)).toEqual(asDirect(routeInput));
  });
});
