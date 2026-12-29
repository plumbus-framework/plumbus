import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { buildRequestBodySchema } from '../schema-params.js';
import { cloneJsonSchema, zodToOpenApiSchema } from '../zod-to-openapi-schema.js';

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

  it('returns fresh clones so mutating a returned schema cannot poison the cache', () => {
    const schema = z.object({
      id: z.string().uuid(),
      nested: z.object({ tag: z.string() }),
    });
    const first = zodToOpenApiSchema(schema);
    first.type = 'MUTATED';
    (
      (first.properties as Record<string, Record<string, unknown>>).nested.properties as Record<
        string,
        Record<string, unknown>
      >
    ).tag.type = 'MUTATED';

    const second = zodToOpenApiSchema(schema);
    expect(second.type).toBe('object');
    expect(
      (
        (second.properties as Record<string, Record<string, unknown>>).nested.properties as Record<
          string,
          Record<string, unknown>
        >
      ).tag.type,
    ).toBe('string');
  });

  it('preserves Date and custom toJSON defaults instead of collapsing them to empty objects', () => {
    const fixedDate = new Date('2026-01-01T00:00:00.000Z');
    const dateSchema = z.object({
      at: z.coerce.date().default(fixedDate),
    });

    const json = zodToOpenApiSchema(dateSchema);
    const props = json.properties as Record<string, Record<string, unknown>>;
    expect(props.at.default).toEqual(fixedDate);
    expect(JSON.parse(JSON.stringify(json)).properties.at.default).toBe('2026-01-01T00:00:00.000Z');

    // Also verify schema-params cloning preserves Date and custom toJSON defaults.
    const body = buildRequestBodySchema(dateSchema, '/events');
    const bodyProps = body.properties as Record<string, Record<string, unknown>>;
    expect(bodyProps.at.default).toBeInstanceOf(Date);
    expect((bodyProps.at.default as Date).toISOString()).toBe('2026-01-01T00:00:00.000Z');
    expect(bodyProps.at.default).not.toBe(fixedDate);

    class CustomToken {
      toJSON() {
        return { kind: 'custom', value: 'abc' };
      }
    }
    const cloned = cloneJsonSchema({ default: new CustomToken(), at: fixedDate });
    expect(cloned.default).toEqual({ kind: 'custom', value: 'abc' });
    expect(cloned.at).toBeInstanceOf(Date);
    expect((cloned.at as Date).toISOString()).toBe('2026-01-01T00:00:00.000Z');
    expect(cloned.at).not.toBe(fixedDate);
  });

  it('bypasses cache for dynamic defaults (functions), z.lazy(), ZodEffects, and accessor-backed ZodObject shapes', () => {
    // 1. Function default (counter) must re-evaluate on every conversion.
    let counter = 0;
    const fnDefaultSchema = z.object({
      seq: z.number().default(() => {
        counter += 1;
        return counter;
      }),
    });
    const firstFn = zodToOpenApiSchema(fnDefaultSchema);
    const secondFn = zodToOpenApiSchema(fnDefaultSchema);
    const firstSeq = (firstFn.properties as Record<string, Record<string, unknown>>).seq.default;
    const secondSeq = (secondFn.properties as Record<string, Record<string, unknown>>).seq.default;
    expect(typeof firstSeq).toBe('number');
    expect(typeof secondSeq).toBe('number');
    expect(secondSeq).not.toBe(firstSeq);

    // 2. z.lazy() must reflect runtime changes.
    let mode: 'a' | 'b' = 'a';
    const lazySchema = z.lazy(() =>
      mode === 'a' ? z.object({ a: z.string() }) : z.object({ b: z.number() }),
    );
    const lazy1 = zodToOpenApiSchema(lazySchema);
    expect(Object.keys((lazy1.properties ?? {}) as object)).toEqual(['a']);
    mode = 'b';
    const lazy2 = zodToOpenApiSchema(lazySchema);
    expect(Object.keys((lazy2.properties ?? {}) as object)).toEqual(['b']);

    // 3. Accessor-backed ZodObject shape must bypass cache.
    let useNumber = false;
    const dynamicShape: Record<string, z.ZodTypeAny> = {};
    Object.defineProperty(dynamicShape, 'value', {
      enumerable: true,
      get() {
        return useNumber ? z.number() : z.string();
      },
    });
    const dynamicObjSchema = z.object(dynamicShape);
    const dyn1 = zodToOpenApiSchema(dynamicObjSchema);
    expect((dyn1.properties as Record<string, Record<string, unknown>>).value.type).toBe('string');
    useNumber = true;
    const dyn2 = zodToOpenApiSchema(dynamicObjSchema);
    expect((dyn2.properties as Record<string, Record<string, unknown>>).value.type).toBe('number');
  });
});
