import type { z } from 'zod';

type JsonSchema = Record<string, unknown>;

/** What `JSON.stringify` can make of a validated value besides its described form. */
interface JsonOutcome {
  /** Nothing: a property is left out, an array item becomes `null`. */
  absent: boolean;
  /** `null`: an infinite number. */
  nullish: boolean;
}

const AS_DESCRIBED: JsonOutcome = { absent: false, nullish: false };
const ANYTHING: JsonOutcome = { absent: true, nullish: true };

interface ZodDefinition {
  typeName?: string;
  checks?: Array<{ kind: string }>;
  effect?: { type?: string };
  value?: unknown;
  innerType?: z.ZodTypeAny;
  schema?: z.ZodTypeAny;
  type?: z.ZodTypeAny;
  out?: z.ZodTypeAny;
  left?: z.ZodTypeAny;
  right?: z.ZodTypeAny;
  options?: z.ZodTypeAny[] | Map<unknown, z.ZodTypeAny>;
  items?: z.ZodTypeAny[];
  rest?: z.ZodTypeAny | null;
  valueType?: z.ZodTypeAny;
  catchall?: z.ZodTypeAny;
  shape?: () => Record<string, z.ZodTypeAny>;
}

function isRecord(value: unknown): value is JsonSchema {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function eitherOf(outcomes: JsonOutcome[]): JsonOutcome {
  return {
    absent: outcomes.some((outcome) => outcome.absent),
    nullish: outcomes.some((outcome) => outcome.nullish),
  };
}

/** Looks through wrappers and unions; a type it does not know can be anything. */
function outcomeOf(schema: z.ZodTypeAny | null | undefined): JsonOutcome {
  if (!schema) return ANYTHING;
  const def = schema._def as ZodDefinition;
  switch (def.typeName) {
    case 'ZodString':
    case 'ZodBoolean':
    case 'ZodDate':
    case 'ZodNull':
    case 'ZodEnum':
    case 'ZodNativeEnum':
    case 'ZodObject':
    case 'ZodArray':
    case 'ZodTuple':
    case 'ZodRecord':
    case 'ZodMap':
    case 'ZodSet':
      return AS_DESCRIBED;
    case 'ZodNumber': {
      const has = (kind: string) => def.checks?.some((check) => check.kind === kind) === true;
      const finite = has('int') || has('finite') || (has('min') && has('max'));
      return { absent: false, nullish: !finite };
    }
    case 'ZodLiteral':
      return {
        absent: def.value === undefined || typeof def.value === 'symbol',
        nullish: typeof def.value === 'number' && !Number.isFinite(def.value),
      };
    case 'ZodOptional':
      return { ...outcomeOf(def.innerType), absent: true };
    case 'ZodNullable':
    case 'ZodDefault':
    case 'ZodReadonly':
      return outcomeOf(def.innerType);
    case 'ZodBranded':
      return outcomeOf(def.type);
    case 'ZodPipeline':
      return outcomeOf(def.out);
    case 'ZodEffects':
      return def.effect?.type === 'transform' ? ANYTHING : outcomeOf(def.schema);
    case 'ZodUnion':
    case 'ZodDiscriminatedUnion':
      return eitherOf([...(def.options?.values() ?? [])].map(outcomeOf));
    case 'ZodIntersection':
      return eitherOf([outcomeOf(def.left), outcomeOf(def.right)]);
    default:
      return ANYTHING;
  }
}

function allowNull(json: unknown): unknown {
  if (!isRecord(json) || Object.keys(json).length === 0) return json;
  if (json.enum === undefined && json.const === undefined) {
    const types = Array.isArray(json.type) ? json.type : [json.type];
    if (types.includes('null')) return json;
    if (json.type !== undefined) return { ...json, type: [...types, 'null'] };
  }
  return { anyOf: [json, { type: 'null' }] };
}

/** An item of an array: a missing value is written as `null` there. */
function describeItem(json: unknown, schema: z.ZodTypeAny | null | undefined): unknown {
  const outcome = outcomeOf(schema);
  return outcome.absent || outcome.nullish ? allowNull(json) : json;
}

/** A property or record value: a missing value is left out there. */
function describeValue(json: unknown, schema: z.ZodTypeAny | null | undefined): unknown {
  return outcomeOf(schema).nullish ? allowNull(json) : json;
}

/**
 * Adjust a container converted from Zod to what `JSON.stringify` makes of the values in it: a
 * missing property is not required, and an infinite number or a missing item is `null`.
 */
export function describeJsonContents<T extends object | undefined>(json: T, rawDef: unknown): T {
  if (!isRecord(json)) return json;
  const def = rawDef as ZodDefinition;
  const out: JsonSchema = { ...json };
  switch (def.typeName) {
    case 'ZodObject': {
      const shape = def.shape?.() ?? {};
      if (isRecord(json.properties)) {
        out.properties = Object.fromEntries(
          Object.entries(json.properties).map(([name, child]) => [
            name,
            describeValue(child, shape[name]),
          ]),
        );
      }
      if (Array.isArray(json.required)) {
        const required = json.required.filter((name) => !outcomeOf(shape[name as string]).absent);
        if (required.length > 0) out.required = required;
        else delete out.required;
      }
      if (isRecord(json.additionalProperties)) {
        out.additionalProperties = describeValue(json.additionalProperties, def.catchall);
      }
      return out as T;
    }
    case 'ZodArray':
      if (json.items !== undefined) out.items = describeItem(json.items, def.type);
      return out as T;
    case 'ZodTuple':
      if (Array.isArray(json.items)) {
        out.items = json.items.map((item, index) => describeItem(item, def.items?.[index]));
      }
      if (json.additionalItems !== undefined) {
        out.additionalItems = describeItem(json.additionalItems, def.rest);
      }
      return out as T;
    case 'ZodRecord':
      if (isRecord(json.additionalProperties)) {
        out.additionalProperties = describeValue(json.additionalProperties, def.valueType);
      }
      return out as T;
    default:
      return json;
  }
}
