import type { z } from 'zod';

type JsonSchema = Record<string, unknown>;

/** The parts of a zod 4 definition this reads (`schema._zod.def`). */
interface ZodDefinition {
  type: string;
  format?: string;
  checks?: unknown[];
  shape?: Record<string, z.core.$ZodType>;
  catchall?: z.core.$ZodType;
  element?: z.core.$ZodType;
  items?: z.core.$ZodType[];
  rest?: z.core.$ZodType | null;
  valueType?: z.core.$ZodType;
  options?: z.core.$ZodType[];
  left?: z.core.$ZodType;
  right?: z.core.$ZodType;
  innerType?: z.core.$ZodType;
  out?: z.core.$ZodType;
  getter?: () => z.core.$ZodType;
  values?: unknown[];
  entries?: Record<string, string | number>;
}

interface CheckDefinition {
  check?: string;
  format?: string;
  value?: unknown;
  inclusive?: boolean;
  minimum?: number;
  maximum?: number;
  length?: number;
}

/** What `JSON.stringify` makes of a value of some type. */
interface Described {
  schema: JsonSchema;
  /**
   * The value can be missing from the JSON: a property is left out then, and an array item is
   * written as `null`.
   */
  absent: boolean;
}

/** Any value: a transform's result, a class instance, a type this does not know. */
const OPEN: Described = Object.freeze({ schema: Object.freeze({}), absent: true });

function present(schema: JsonSchema): Described {
  return { schema, absent: false };
}

function definitionOf(schema: z.core.$ZodType): ZodDefinition {
  return schema._zod.def as unknown as ZodDefinition;
}

function checksOf(def: ZodDefinition): CheckDefinition[] {
  return (def.checks ?? []).map((check) => (check as { _zod: { def: CheckDefinition } })._zod.def);
}

/** Limits a value still keeps when it is returned; none after an `overwrite` changed it. */
function limitsOf(def: ZodDefinition): JsonSchema {
  const checks = checksOf(def);
  if (checks.some((check) => check.check === 'overwrite')) return {};
  const out: JsonSchema = {};
  const lower = (key: string, value: number) => {
    out[key] = Math.max(value, typeof out[key] === 'number' ? out[key] : value);
  };
  const upper = (key: string, value: number) => {
    out[key] = Math.min(value, typeof out[key] === 'number' ? out[key] : value);
  };
  for (const check of checks) {
    if (def.type === 'number' && typeof check.value === 'number') {
      if (check.check === 'greater_than') {
        lower(check.inclusive ? 'minimum' : 'exclusiveMinimum', check.value);
      }
      if (check.check === 'less_than') {
        upper(check.inclusive ? 'maximum' : 'exclusiveMaximum', check.value);
      }
    }
    if (def.type === 'array') {
      const least = check.minimum ?? check.length;
      const most = check.maximum ?? check.length;
      if (least !== undefined) lower('minItems', least);
      if (most !== undefined) upper('maxItems', most);
    }
    // No `minLength`: JSON Schema counts code points, some zod 4 releases the more numerous
    // UTF-16 units.
    if (def.type === 'string') {
      const most = check.maximum ?? check.length;
      if (most !== undefined) upper('maxLength', most);
    }
  }
  return out;
}

function isWholeNumber(def: ZodDefinition): boolean {
  return [def, ...checksOf(def)].some((entry) =>
    ['safeint', 'int32', 'uint32'].includes(entry.format ?? ''),
  );
}

/** One of `values`, as JSON; a value JSON cannot hold leaves the property out. */
function oneOfValues(values: readonly unknown[]): Described {
  const kept = values.filter((value) => value !== undefined);
  const schema =
    kept.length === 1 ? { const: kept[0] } : kept.length > 0 ? { enum: [...new Set(kept)] } : {};
  return { schema, absent: kept.length < values.length };
}

function nullable(schema: JsonSchema): JsonSchema {
  if (Object.keys(schema).length === 0) return schema;
  return typeof schema.type === 'string' && schema.enum === undefined && schema.const === undefined
    ? { ...schema, type: [schema.type, 'null'] }
    : { anyOf: [schema, { type: 'null' }] };
}

/** An array item: a missing value is written as `null` there. */
function item(described: Described): JsonSchema {
  return described.absent ? nullable(described.schema) : described.schema;
}

function describe(schema: z.core.$ZodType | null | undefined, open: Set<unknown>): Described {
  // A schema that contains itself is left open where it repeats.
  if (!schema || open.has(schema)) return OPEN;
  open.add(schema);
  try {
    const described = describeType(definitionOf(schema), (child) => describe(child, open));
    const { description } = schema as { description?: unknown };
    return typeof description === 'string'
      ? { ...described, schema: { ...described.schema, description } }
      : described;
  } finally {
    open.delete(schema);
  }
}

function describeType(
  def: ZodDefinition,
  recurse: (schema: z.core.$ZodType | null | undefined) => Described,
): Described {
  switch (def.type) {
    case 'string':
    case 'template_literal':
      // Without `format` and `pattern`: a validator can read those more strictly than zod.
      return present({ type: 'string', ...limitsOf(def) });
    case 'number':
      return present({ type: isWholeNumber(def) ? 'integer' : 'number', ...limitsOf(def) });
    case 'boolean':
    case 'success':
      return present({ type: 'boolean' });
    case 'null':
      return present({ type: 'null' });
    case 'date':
      return present({ type: 'string' });
    case 'undefined':
    case 'void':
      return { schema: {}, absent: true };
    case 'literal':
      return oneOfValues(def.values ?? []);
    case 'enum':
      return oneOfValues(enumValues(def.entries ?? {}));
    case 'object': {
      const properties: Record<string, JsonSchema> = {};
      const required: string[] = [];
      for (const [name, child] of Object.entries(def.shape ?? {})) {
        const described = recurse(child);
        properties[name] = described.schema;
        if (!described.absent) required.push(name);
      }
      // No `additionalProperties: false`: a client that validates results must not refuse one
      // because a later release added a field.
      const rest = def.catchall ? recurse(def.catchall).schema : undefined;
      return present({
        type: 'object',
        properties,
        ...(required.length > 0 ? { required } : {}),
        ...(rest && definitionOf(def.catchall as z.core.$ZodType).type !== 'never'
          ? { additionalProperties: rest }
          : {}),
      });
    }
    case 'record':
      return present({ type: 'object', additionalProperties: recurse(def.valueType).schema });
    case 'array':
      return present({ type: 'array', items: item(recurse(def.element)), ...limitsOf(def) });
    case 'tuple': {
      // By position would need `items: []` or `prefixItems`, depending on the client's dialect.
      const items = [...(def.items ?? []), ...(def.rest ? [def.rest] : [])].map((child) =>
        item(recurse(child)),
      );
      return present({
        type: 'array',
        ...(items.length > 0 ? { items: { anyOf: items } } : {}),
        ...(def.rest ? {} : { maxItems: items.length }),
      });
    }
    case 'union': {
      const branches = (def.options ?? []).map(recurse);
      return {
        schema: { anyOf: branches.map((branch) => branch.schema) },
        absent: branches.some((branch) => branch.absent),
      };
    }
    case 'intersection': {
      const sides = [recurse(def.left), recurse(def.right)];
      return {
        schema: { allOf: sides.map((side) => side.schema) },
        absent: sides.some((side) => side.absent),
      };
    }
    case 'optional':
      return { ...recurse(def.innerType), absent: true };
    case 'nonoptional':
      return { ...recurse(def.innerType), absent: false };
    case 'nullable': {
      const inner = recurse(def.innerType);
      return { ...inner, schema: nullable(inner.schema) };
    }
    case 'default':
    case 'prefault':
    case 'readonly':
      return recurse(def.innerType);
    case 'pipe':
      return recurse(def.out);
    case 'lazy':
      return recurse(def.getter?.());
    case 'map':
    case 'set':
      // Written as `{}`, whatever is in them.
      return present({});
    default:
      // `transform`, `catch` (its fallback is returned as it is), `custom`, …
      return OPEN;
  }
}

/** Values of a string or TypeScript enum; the latter also lists its numbers' names. */
function enumValues(entries: Record<string, string | number>): Array<string | number> {
  const numbers = new Set(Object.values(entries).filter((value) => typeof value === 'number'));
  return Object.entries(entries)
    .filter(([key]) => !numbers.has(Number(key)))
    .map(([, value]) => value);
}

/**
 * JSON Schema of what `JSON.stringify` writes for a value `schema` returned. It never refuses
 * such a value; where the shape is not known it allows anything.
 */
export function zodToJsonOutputSchema(schema: z.core.$ZodType): JsonSchema {
  return describe(schema, new Set()).schema;
}
