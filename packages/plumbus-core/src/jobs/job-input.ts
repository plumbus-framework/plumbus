import { isDeepStrictEqual } from 'node:util';
import type { z } from 'zod';
import { DataValidationError } from '../errors/index.js';

function jobJson(input: unknown): unknown {
  try {
    return JSON.parse(
      JSON.stringify(input, (_key, value) => {
        if (typeof value === 'bigint') return value.toString();
        if (value instanceof Set) return [...value];
        return value;
      }),
    );
  } catch {
    throw new DataValidationError('Job input must be JSON serializable');
  }
}

/** Treat a throwing coercion on a candidate wire format as a failed round trip. */
function parseStored(schema: z.ZodTypeAny, candidate: unknown) {
  try {
    const replay = schema.safeParse(structuredClone(candidate));
    return replay.success ? replay : undefined;
  } catch {
    return undefined;
  }
}

// JSON omits undefined object members. Keep array positions and non-JSON
// types intact so a lossy transform cannot pass by serializing to the same text.
function omitUndefined(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(omitUndefined);
  if (
    value === null ||
    typeof value !== 'object' ||
    Object.getPrototypeOf(value) !== Object.prototype
  )
    return value;
  return Object.fromEntries(
    Object.entries(value)
      .filter(([, item]) => item !== undefined)
      .map(([key, item]) => [key, omitUndefined(item)]),
  );
}

function sameJobInput(left: unknown, right: unknown): boolean {
  return (
    isDeepStrictEqual(left, right) || isDeepStrictEqual(omitUndefined(left), omitUndefined(right))
  );
}

export function matchesJobInput(
  schema: z.ZodTypeAny,
  candidate: unknown,
  expected: unknown,
): boolean {
  const replay = parseStored(schema, candidate);
  return replay !== undefined && sameJobInput(replay.data, expected);
}

/**
 * Some transforms need the submitted value (e.g. incrementing a number). Only
 * restore values at paths retained by the schema, including inside arrays.
 * Keep redacted text out of storage. Text can be recovered only when the result
 * already contains it or represents the same number in JSON.
 */
function restoreInputValues(submitted: unknown, normalized: unknown, replayed: unknown): unknown {
  if (isDeepStrictEqual(normalized, replayed)) return normalized;
  if (Array.isArray(submitted)) {
    if (!Array.isArray(normalized) || submitted.length !== normalized.length) return normalized;
    return normalized.map((item, index) =>
      restoreInputValues(
        submitted[index],
        item,
        Array.isArray(replayed) ? replayed[index] : undefined,
      ),
    );
  }
  if (submitted !== null && typeof submitted === 'object') {
    if (normalized === null || typeof normalized !== 'object' || Array.isArray(normalized))
      return normalized;
    return Object.fromEntries(
      Object.entries(normalized).map(([key, item]) => [
        key,
        Object.hasOwn(submitted, key)
          ? restoreInputValues(
              (submitted as Record<string, unknown>)[key],
              item,
              (replayed as Record<string, unknown> | undefined)?.[key],
            )
          : item,
      ]),
    );
  }
  if (typeof submitted === 'string') {
    if (typeof normalized === 'number' && Number(submitted) === normalized) return submitted;
    if (typeof normalized === 'string' && normalized.includes(submitted)) return submitted;
    return normalized;
  }
  return replayed !== undefined && typeof normalized === typeof submitted ? submitted : normalized;
}

/** Find a JSON input that produces exactly the validated handler value on a worker. */
export function prepareJobInput(schema: z.ZodTypeAny, submitted: unknown) {
  let detached: unknown;
  try {
    detached = structuredClone(submitted);
  } catch {
    throw new DataValidationError('Job input must be JSON serializable');
  }
  const parsed = schema.safeParse(detached);
  if (!parsed.success) throw new DataValidationError('Invalid job input');

  let inputJson = jobJson(parsed.data);
  let replay = parseStored(schema, inputJson);
  if (!replay || !sameJobInput(replay.data, parsed.data)) {
    const original = jobJson(submitted);
    // A type-changing transform may reject its own output. Recover compatible
    // text inputs first so that a replay can identify which other values changed.
    if (!replay) {
      inputJson = restoreInputValues(original, inputJson, undefined);
      replay = parseStored(schema, inputJson);
    }
    if (replay && !sameJobInput(replay.data, parsed.data)) {
      inputJson = restoreInputValues(original, inputJson, replay.data);
      replay = parseStored(schema, inputJson);
    }
    if (!replay || !sameJobInput(replay.data, parsed.data)) {
      throw new DataValidationError('Job input schema must safely round trip through JSON');
    }
  }
  return { inputJson: inputJson as Record<string, unknown>, validated: replay.data };
}
