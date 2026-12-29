/** Strict, bounded JSON shared by request validation and response decoding. */
import { z } from '@plumbus/core/zod';
import type { DecisionJson } from './types.js';

export const MAX_JSON_DEPTH = 64;
const MAX_DUPLICATE_LINEAR_KEYS = 16;

export const INVALID_JSON = Symbol('INVALID_JSON');

/** Native ES2024 UTF-16 surrogate check (Node 20+); typed locally because tsconfig lib targets ES2023. */
export function isWellFormedString(value: string): boolean {
  return (value as string & { isWellFormed(): boolean }).isWellFormed();
}

export interface ValidatedFrozenJsonMeta {
  readonly containerDepth: number;
  json?: string;
  bytes?: number;
}

const validatedFrozenJson = new WeakMap<object, ValidatedFrozenJsonMeta>();

/**
 * Single-pass recursive validator enforcing strict JSON constraints:
 * - finite numbers, booleans, null, well-formed UTF-16 strings & keys
 * - plain objects only (Object.prototype or null) without own __proto__
 * - dense arrays only (no sparse holes)
 * - max 64 nested containers
 */
export function findDecisionJsonError(value: unknown, depth = 0): string | null {
  if (value === null) return null;
  const type = typeof value;
  if (type === 'string') {
    return isWellFormedString(value as string) ? null : 'Invalid Unicode surrogate';
  }
  if (type === 'number') {
    return Number.isFinite(value as number) ? null : 'Expected a finite number';
  }
  if (type === 'boolean') return null;
  if (type !== 'object') return 'Expected a valid JSON value';

  const obj = value as object;
  const cached = validatedFrozenJson.get(obj);
  if (cached !== undefined) {
    return depth + cached.containerDepth <= MAX_JSON_DEPTH
      ? null
      : 'JSON nesting exceeds 64 levels';
  }

  if (depth >= MAX_JSON_DEPTH) return 'JSON nesting exceeds 64 levels';

  if (Array.isArray(obj)) {
    const len = obj.length;
    for (let i = 0; i < len; i++) {
      if (!(i in obj)) return 'Sparse arrays are not valid JSON';
      const err = findDecisionJsonError(obj[i], depth + 1);
      if (err !== null) return err;
    }
    return null;
  }

  const prototype = Object.getPrototypeOf(obj);
  if ((prototype !== Object.prototype && prototype !== null) || Object.hasOwn(obj, '__proto__')) {
    return 'Expected a plain JSON object without __proto__';
  }

  const record = obj as Record<string, unknown>;
  for (const key in record) {
    if (!Object.hasOwn(record, key)) continue;
    if (!isWellFormedString(key)) return 'Invalid Unicode surrogate';
    const err = findDecisionJsonError(record[key], depth + 1);
    if (err !== null) return err;
  }
  return null;
}

interface CloneState {
  maxDepth: number;
  error: string | null;
}

function cloneValidJsonNode(
  value: unknown,
  depth: number,
  freeze: boolean,
  reuseFrozen: boolean,
  state: CloneState,
): DecisionJson | typeof INVALID_JSON {
  if (value === null) return null;
  const type = typeof value;
  if (type === 'string') {
    if (isWellFormedString(value as string)) return value as string;
    state.error = 'Invalid Unicode surrogate';
    return INVALID_JSON;
  }
  if (type === 'number') {
    if (Number.isFinite(value as number)) return value as number;
    state.error = 'Expected a finite number';
    return INVALID_JSON;
  }
  if (type === 'boolean') return value as boolean;
  if (type !== 'object') {
    state.error = 'Expected a valid JSON value';
    return INVALID_JSON;
  }

  const obj = value as object;
  if (reuseFrozen) {
    const cached = validatedFrozenJson.get(obj);
    if (cached !== undefined) {
      const total = depth + cached.containerDepth;
      if (total > MAX_JSON_DEPTH) {
        state.error = 'JSON nesting exceeds 64 levels';
        return INVALID_JSON;
      }
      if (total > state.maxDepth) state.maxDepth = total;
      return obj as DecisionJson;
    }
  }

  if (depth >= MAX_JSON_DEPTH) {
    state.error = 'JSON nesting exceeds 64 levels';
    return INVALID_JSON;
  }
  const nextDepth = depth + 1;
  if (nextDepth > state.maxDepth) state.maxDepth = nextDepth;

  if (Array.isArray(obj)) {
    const len = obj.length;
    const out: DecisionJson[] = new Array(len);
    for (let i = 0; i < len; i++) {
      if (!(i in obj)) {
        state.error = 'Sparse arrays are not valid JSON';
        return INVALID_JSON;
      }
      const cloned = cloneValidJsonNode(obj[i], nextDepth, freeze, reuseFrozen, state);
      if (cloned === INVALID_JSON) return INVALID_JSON;
      out[i] = cloned;
    }
    return freeze ? Object.freeze(out) : out;
  }

  const prototype = Object.getPrototypeOf(obj);
  if ((prototype !== Object.prototype && prototype !== null) || Object.hasOwn(obj, '__proto__')) {
    state.error = 'Expected a plain JSON object without __proto__';
    return INVALID_JSON;
  }

  const record = obj as Record<string, unknown>;
  const out: Record<string, DecisionJson> = {};
  for (const key in record) {
    if (!Object.hasOwn(record, key)) continue;
    if (!isWellFormedString(key)) {
      state.error = 'Invalid Unicode surrogate';
      return INVALID_JSON;
    }
    const cloned = cloneValidJsonNode(record[key], nextDepth, freeze, reuseFrozen, state);
    if (cloned === INVALID_JSON) return INVALID_JSON;
    out[key] = cloned;
  }
  return freeze ? Object.freeze(out) : out;
}

/**
 * Single-pass validate + snapshot of any DecisionJson value.
 * When `freeze` is true, deeply freezes the cloned plain objects/arrays and
 * registers the root in `validatedFrozenJson` with its exact container depth.
 * When `reuseFrozen` is true (defaulting to `freeze`), already-validated deeply-frozen
 * subtrees are returned by reference without re-traversing them.
 */
export function cloneValidDecisionJson(
  value: unknown,
  depth = 0,
  freeze = false,
  reuseFrozen = freeze,
): { value: DecisionJson; containerDepth: number } | typeof INVALID_JSON {
  const state: CloneState = { maxDepth: depth, error: null };
  const cloned = cloneValidJsonNode(value, depth, freeze, reuseFrozen, state);
  if (cloned === INVALID_JSON) return INVALID_JSON;
  const containerDepth = state.maxDepth - depth;
  if (freeze && cloned !== null && typeof cloned === 'object' && !validatedFrozenJson.has(cloned)) {
    validatedFrozenJson.set(cloned, { containerDepth });
  }
  return { value: cloned, containerDepth };
}

/** Fast deep mutable clone for already-validated DecisionJson values (e.g. small questions). */
export function cloneMutableDecisionJson<T extends DecisionJson>(value: T): T {
  if (value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) {
    const len = value.length;
    const out = new Array(len);
    for (let i = 0; i < len; i++) {
      out[i] = cloneMutableDecisionJson(value[i] as DecisionJson);
    }
    return out as unknown as T;
  }
  const record = value as Record<string, DecisionJson>;
  const out: Record<string, DecisionJson> = {};
  for (const key in record) {
    if (!Object.hasOwn(record, key)) continue;
    out[key] = cloneMutableDecisionJson(record[key] as DecisionJson);
  }
  return out as T;
}

/**
 * Serializes an already-validated DecisionJson value, reusing cached JSON strings
 * for deeply-frozen validated subtrees (e.g. `{ state, questions, model }`).
 */
export function stringifyDecisionJson(value: DecisionJson): string {
  if (value !== null && typeof value === 'object') {
    const cached = validatedFrozenJson.get(value);
    if (cached?.json !== undefined) return cached.json;
    if (!Array.isArray(value)) {
      let hasCachedChild = false;
      const record = value as Record<string, DecisionJson>;
      for (const key in record) {
        if (!Object.hasOwn(record, key)) continue;
        const child = record[key];
        if (
          child !== null &&
          typeof child === 'object' &&
          validatedFrozenJson.get(child)?.json !== undefined
        ) {
          hasCachedChild = true;
          break;
        }
      }
      if (hasCachedChild) {
        let out = '{';
        let first = true;
        for (const key in record) {
          if (!Object.hasOwn(record, key)) continue;
          if (!first) out += ',';
          first = false;
          const child = record[key] as DecisionJson;
          const childJson =
            child !== null && typeof child === 'object'
              ? validatedFrozenJson.get(child)?.json
              : undefined;
          out += `${JSON.stringify(key)}:${childJson ?? JSON.stringify(child)}`;
        }
        return `${out}}`;
      }
    }
  }
  return JSON.stringify(value);
}

const UnicodeString = z
  .string()
  .refine((value) => isWellFormedString(value), 'Invalid Unicode surrogate');

export function jsonRecord<T extends z.ZodTypeAny>(schema: T) {
  return z
    .custom<Record<string, z.input<T>>>((value) => {
      if (value === null || typeof value !== 'object') return false;
      const prototype = Object.getPrototypeOf(value);
      return (
        (prototype === Object.prototype || prototype === null) && !Object.hasOwn(value, '__proto__')
      );
    }, 'Expected a plain JSON object without __proto__')
    .pipe(z.record(UnicodeString, schema));
}

/** Non-cloning validator for JSON values freshly created by JSON.parse. */
const DecisionParsedJsonSchema: z.ZodType<DecisionJson> = z.custom<DecisionJson>(
  (value): value is DecisionJson => findDecisionJsonError(value) === null,
  (value) => ({ message: findDecisionJsonError(value) ?? 'Invalid JSON value' }),
);

/** Plain JSON with finite numbers, valid Unicode, and at most 64 nested containers. */
export const DecisionJsonSchema: z.ZodType<DecisionJson> = z
  .custom<DecisionJson>(() => true)
  .transform((value, context): DecisionJson => {
    const state: CloneState = { maxDepth: 0, error: null };
    const cloned = cloneValidJsonNode(value, 0, false, false, state);
    if (cloned === INVALID_JSON) {
      context.addIssue({
        code: 'custom',
        message: state.error ?? 'Invalid JSON value',
      });
      return z.NEVER;
    }
    return cloned;
  });

interface JsonTextFrame {
  kind: 1 | 2; // 1 = object, 2 = array
  expectKey: boolean;
  keyList: string[];
  keySet: Set<string> | undefined;
}

/**
 * Single-pass charCode scanner over syntax-valid JSON text that rejects:
 * - duplicate decoded object keys (handles escape sequences via JSON.parse only when escaped)
 * - container nesting deeper than 64 levels
 */
function scanJsonTextStructure(text: string): string | null {
  const len = text.length;
  const frames: JsonTextFrame[] = [];
  let depth = 0;

  for (let i = 0; i < len; i++) {
    const c = text.charCodeAt(i);
    if (c === 34 /* " */) {
      const start = i;
      let hasEscape = false;
      i++;
      while (i < len) {
        const ch = text.charCodeAt(i);
        if (ch === 92 /* \ */) {
          hasEscape = true;
          i += 2;
          continue;
        }
        if (ch === 34 /* " */) break;
        i++;
      }
      if (depth > 0) {
        const frame = frames[depth - 1] as JsonTextFrame;
        if (frame.kind === 1 && frame.expectKey) {
          const key: string = hasEscape
            ? (JSON.parse(text.slice(start, i + 1)) as string)
            : text.slice(start + 1, i);
          if (frame.keySet !== undefined) {
            if (frame.keySet.has(key)) return 'Duplicate JSON key';
            frame.keySet.add(key);
          } else {
            const list = frame.keyList;
            for (let k = 0; k < list.length; k++) {
              if (list[k] === key) return 'Duplicate JSON key';
            }
            if (list.length >= MAX_DUPLICATE_LINEAR_KEYS) {
              const set = new Set(list);
              set.add(key);
              frame.keySet = set;
            } else {
              list.push(key);
            }
          }
          frame.expectKey = false;
        }
      }
    } else if (c === 123 /* { */) {
      if (depth >= MAX_JSON_DEPTH) return 'JSON nesting exceeds 64 levels';
      let frame = frames[depth];
      if (frame === undefined) {
        frame = { kind: 1, expectKey: true, keyList: [], keySet: undefined };
        frames[depth] = frame;
      } else {
        frame.kind = 1;
        frame.expectKey = true;
        frame.keyList.length = 0;
        frame.keySet = undefined;
      }
      depth++;
    } else if (c === 91 /* [ */) {
      if (depth >= MAX_JSON_DEPTH) return 'JSON nesting exceeds 64 levels';
      let frame = frames[depth];
      if (frame === undefined) {
        frame = { kind: 2, expectKey: false, keyList: [], keySet: undefined };
        frames[depth] = frame;
      } else {
        frame.kind = 2;
        frame.expectKey = false;
      }
      depth++;
    } else if (c === 125 /* } */ || c === 93 /* ] */) {
      depth--;
    } else if (c === 44 /* , */) {
      if (depth > 0) {
        const frame = frames[depth - 1] as JsonTextFrame;
        if (frame.kind === 1) frame.expectKey = true;
      }
    }
  }
  return null;
}

/** JSON.parse checks grammar; this scan additionally rejects duplicate decoded keys. */
export const DecisionJsonTextSchema = z
  .string()
  .transform((text, context): unknown => {
    let value: unknown;
    try {
      value = JSON.parse(text);
    } catch {
      context.addIssue({ code: 'custom', message: 'Invalid JSON syntax' });
      return z.NEVER;
    }
    const structureError = scanJsonTextStructure(text);
    if (structureError !== null) {
      context.addIssue({ code: 'custom', message: structureError });
      return z.NEVER;
    }
    return value;
  })
  .pipe(DecisionParsedJsonSchema);
