import type { z } from 'zod';

const PARSE_FAIL = Symbol('plumbus.fastValidator.fail');

/**
 * Pure, single-pass validating parser compiled from an eligible Zod schema AST.
 *
 * Contract:
 * - Returning a value other than the internal failure sentinel guarantees that
 *   `schema.safeParse(value)` would succeed and return a structurally identical
 *   value with fresh copies of objects, arrays, tuples, and records (matching
 *   Zod 3's container-copy semantics, while preserving references for `z.any()`
 *   and `z.unknown()`).
 * - Returning the failure sentinel signals that `fastSafeParse` must delegate to
 *   `schema.safeParse(value)` to produce exact Zod error issues or handle
 *   edge-case inputs (non-plain prototypes, sparse arrays, getters, etc.).
 */
export type FastParseFn = (value: unknown) => unknown;

interface CompiledNode {
  parse: FastParseFn;
  /** True iff `parse(undefined)` is guaranteed to succeed. */
  acceptsUndefined: boolean;
  /**
   * True iff there exists any input that Zod accepts where `parse(value)`
   * conservatively returns `PARSE_FAIL`. Non-last union branches must have
   * `mayNormalize === false` so branch selection order always matches Zod.
   */
  mayNormalize: boolean;
  /** Optional primitive kind tag for specialized tight array/object loops. */
  primitiveTag?: 'string' | 'number' | 'boolean';
}

interface ZodDefLike {
  typeName?: string;
  coerce?: boolean;
  checks?: readonly Record<string, unknown>[];
  value?: unknown;
  values?: readonly unknown[] | Record<string, unknown>;
  innerType?: z.ZodTypeAny;
  type?: z.ZodTypeAny;
  minLength?: { value: number } | null;
  maxLength?: { value: number } | null;
  exactLength?: { value: number } | null;
  shape?: () => Record<string, z.ZodTypeAny>;
  unknownKeys?: string;
  catchall?: z.ZodTypeAny;
  keyType?: z.ZodTypeAny;
  valueType?: z.ZodTypeAny;
  discriminator?: string;
  optionsMap?: Map<unknown, z.ZodTypeAny>;
  options?: readonly z.ZodTypeAny[];
  items?: readonly z.ZodTypeAny[];
  rest?: z.ZodTypeAny | null;
}

const OBJECT_PROTOTYPE = Object.prototype;
const hasOwn = Object.hasOwn;
const lookupGetter = (
  OBJECT_PROTOTYPE as unknown as {
    __lookupGetter__: (this: object, prop: PropertyKey) => (() => unknown) | undefined;
  }
).__lookupGetter__;
const MAX_COMPILE_DEPTH = 128;
const MAX_UNION_OPTIONS = 16;

const validatorCache = new WeakMap<object, FastParseFn | null>();

// ── Shared Primitive Parsers ──

function parsePlainString(v: unknown): unknown {
  return typeof v === 'string' ? v : PARSE_FAIL;
}

function parsePlainNumber(v: unknown): unknown {
  return typeof v === 'number' && !Number.isNaN(v) ? v : PARSE_FAIL;
}

function parsePlainBoolean(v: unknown): unknown {
  return typeof v === 'boolean' ? v : PARSE_FAIL;
}

function parseNull(v: unknown): unknown {
  return v === null ? null : PARSE_FAIL;
}

function parseUndefined(v: unknown): unknown {
  return v === undefined ? undefined : PARSE_FAIL;
}

function parsePassthrough(v: unknown): unknown {
  return v;
}

function parseNever(): unknown {
  return PARSE_FAIL;
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  if (typeof v !== 'object' || v === null || Object.getPrototypeOf(v) !== OBJECT_PROTOTYPE) {
    return false;
  }
  const rec = v as Record<string, unknown>;
  if (
    hasOwn(rec, 'then') &&
    (lookupGetter.call(rec, 'then') !== undefined || typeof rec.then === 'function')
  ) {
    return false;
  }
  return true;
}

function isUnsafeObjectKey(key: string): boolean {
  return key in OBJECT_PROTOTYPE || key === '__proto__' || key === 'then' || key === 'catch';
}

// ── String Compilation ──

function compileString(def: ZodDefLike): CompiledNode | null {
  if (def.coerce === true) return null;
  const checks = def.checks;
  if (!checks || checks.length === 0) {
    return {
      parse: parsePlainString,
      acceptsUndefined: false,
      mayNormalize: false,
      primitiveTag: 'string',
    };
  }

  const predicates: ((s: string) => boolean)[] = [];
  for (let i = 0; i < checks.length; i++) {
    const check = checks[i];
    if (!check) return null;
    switch (check.kind) {
      case 'min': {
        const min = check.value as number;
        predicates.push((s) => s.length >= min);
        break;
      }
      case 'max': {
        const max = check.value as number;
        predicates.push((s) => s.length <= max);
        break;
      }
      case 'length': {
        const exact = check.value as number;
        predicates.push((s) => s.length === exact);
        break;
      }
      case 'startsWith': {
        const prefix = check.value as string;
        predicates.push((s) => s.startsWith(prefix));
        break;
      }
      case 'endsWith': {
        const suffix = check.value as string;
        predicates.push((s) => s.endsWith(suffix));
        break;
      }
      case 'includes': {
        const needle = check.value as string;
        const position = check.position as number | undefined;
        if (position === undefined) {
          predicates.push((s) => s.includes(needle));
        } else {
          predicates.push((s) => s.includes(needle, position));
        }
        break;
      }
      case 'regex': {
        const regex = check.regex;
        if (!(regex instanceof RegExp) || regex.global || regex.sticky) {
          return null;
        }
        predicates.push((s) => regex.test(s));
        break;
      }
      default:
        // Format checks (email, uuid, url, datetime, ...) and mutating checks
        // (trim, toLowerCase, toUpperCase) always delegate to Zod.
        return null;
    }
  }

  if (predicates.length === 1) {
    const p0 = predicates[0];
    if (!p0) return null;
    return {
      parse: (v) => (typeof v === 'string' && p0(v) ? v : PARSE_FAIL),
      acceptsUndefined: false,
      mayNormalize: false,
    };
  }
  if (predicates.length === 2) {
    const p0 = predicates[0];
    const p1 = predicates[1];
    if (!p0 || !p1) return null;
    return {
      parse: (v) => (typeof v === 'string' && p0(v) && p1(v) ? v : PARSE_FAIL),
      acceptsUndefined: false,
      mayNormalize: false,
    };
  }

  return {
    parse: (v) => {
      if (typeof v !== 'string') return PARSE_FAIL;
      for (let i = 0; i < predicates.length; i++) {
        const pred = predicates[i];
        if (pred && !pred(v)) return PARSE_FAIL;
      }
      return v;
    },
    acceptsUndefined: false,
    mayNormalize: false,
  };
}

// ── Number Compilation ──

function compileNumber(def: ZodDefLike): CompiledNode | null {
  if (def.coerce === true) return null;
  const checks = def.checks;
  if (!checks || checks.length === 0) {
    return {
      parse: parsePlainNumber,
      acceptsUndefined: false,
      mayNormalize: false,
      primitiveTag: 'number',
    };
  }

  const predicates: ((n: number) => boolean)[] = [];
  for (let i = 0; i < checks.length; i++) {
    const check = checks[i];
    if (!check) return null;
    switch (check.kind) {
      case 'min': {
        const min = check.value as number;
        const inclusive = check.inclusive !== false;
        predicates.push(inclusive ? (n) => n >= min : (n) => n > min);
        break;
      }
      case 'max': {
        const max = check.value as number;
        const inclusive = check.inclusive !== false;
        predicates.push(inclusive ? (n) => n <= max : (n) => n < max);
        break;
      }
      case 'int': {
        predicates.push(Number.isInteger);
        break;
      }
      case 'finite': {
        predicates.push(Number.isFinite);
        break;
      }
      default:
        // e.g. multipleOf — delegate to Zod to avoid float precision edge cases
        return null;
    }
  }

  if (predicates.length === 1) {
    const p0 = predicates[0];
    if (!p0) return null;
    return {
      parse: (v) => (typeof v === 'number' && !Number.isNaN(v) && p0(v) ? v : PARSE_FAIL),
      acceptsUndefined: false,
      mayNormalize: false,
    };
  }
  if (predicates.length === 2) {
    const p0 = predicates[0];
    const p1 = predicates[1];
    if (!p0 || !p1) return null;
    return {
      parse: (v) => (typeof v === 'number' && !Number.isNaN(v) && p0(v) && p1(v) ? v : PARSE_FAIL),
      acceptsUndefined: false,
      mayNormalize: false,
    };
  }

  return {
    parse: (v) => {
      if (typeof v !== 'number' || Number.isNaN(v)) return PARSE_FAIL;
      for (let i = 0; i < predicates.length; i++) {
        const pred = predicates[i];
        if (pred && !pred(v)) return PARSE_FAIL;
      }
      return v;
    },
    acceptsUndefined: false,
    mayNormalize: false,
  };
}

// ── Literal / Enum / NativeEnum ──

function compileLiteral(def: ZodDefLike): CompiledNode | null {
  const expected = def.value;
  const t = typeof expected;
  if (
    expected !== null &&
    expected !== undefined &&
    t !== 'string' &&
    t !== 'number' &&
    t !== 'boolean'
  ) {
    return null;
  }
  if (t === 'number' && Number.isNaN(expected as number)) {
    return { parse: parseNever, acceptsUndefined: false, mayNormalize: false };
  }
  return {
    parse: (v) => (v === expected ? v : PARSE_FAIL),
    acceptsUndefined: expected === undefined,
    mayNormalize: false,
  };
}

function compileEnum(def: ZodDefLike): CompiledNode | null {
  if (!Array.isArray(def.values)) return null;
  const values = def.values;
  if (values.length === 0) {
    return { parse: parseNever, acceptsUndefined: false, mayNormalize: false };
  }
  if (values.length === 1) {
    const only = values[0];
    return {
      parse: (v) => (v === only ? v : PARSE_FAIL),
      acceptsUndefined: false,
      mayNormalize: false,
    };
  }
  const set = new Set<unknown>(values);
  return {
    parse: (v) => (typeof v === 'string' && set.has(v) ? v : PARSE_FAIL),
    acceptsUndefined: false,
    mayNormalize: false,
  };
}

function compileNativeEnum(def: ZodDefLike): CompiledNode | null {
  const enumObj = def.values;
  if (typeof enumObj !== 'object' || enumObj === null || Array.isArray(enumObj)) {
    return null;
  }
  const record = enumObj as Record<string, unknown>;
  const validValues: unknown[] = [];
  for (const key of Object.keys(record)) {
    const val = record[key];
    // Mirror Zod's util.getValidEnumValues: skip reverse-mapped numeric enum keys
    if (typeof val === 'string' || typeof val === 'number') {
      if (typeof record[String(val)] === 'number') continue;
      if (typeof val === 'number' && Number.isNaN(val)) return null;
      validValues.push(val);
    } else {
      return null;
    }
  }
  const set = new Set<unknown>(validValues);
  return {
    parse: (v) => ((typeof v === 'string' || typeof v === 'number') && set.has(v) ? v : PARSE_FAIL),
    acceptsUndefined: false,
    mayNormalize: false,
  };
}

// ── Array & Tuple Compilation ──

function compileArray(def: ZodDefLike, depth: number, seen: Set<object>): CompiledNode | null {
  if (!def.type) return null;
  const elem = compileNode(def.type, depth + 1, seen);
  if (!elem) return null;

  const minLen = def.minLength ? def.minLength.value : undefined;
  const maxLen = def.maxLength ? def.maxLength.value : undefined;
  const exactLen = def.exactLength ? def.exactLength.value : undefined;
  const hasLengthBounds = minLen !== undefined || maxLen !== undefined || exactLen !== undefined;
  const mayNormalize = elem.mayNormalize || elem.acceptsUndefined;

  if (!hasLengthBounds) {
    if (elem.primitiveTag === 'string') {
      return {
        parse: (v) => {
          if (!Array.isArray(v)) return PARSE_FAIL;
          const len = v.length;
          const out = new Array<string>(len);
          for (let i = 0; i < len; i++) {
            const el = v[i];
            if (typeof el !== 'string') return PARSE_FAIL;
            out[i] = el;
          }
          return out;
        },
        acceptsUndefined: false,
        mayNormalize: false,
      };
    }
    if (elem.primitiveTag === 'number') {
      return {
        parse: (v) => {
          if (!Array.isArray(v)) return PARSE_FAIL;
          const len = v.length;
          const out = new Array<number>(len);
          for (let i = 0; i < len; i++) {
            const el = v[i];
            if (typeof el !== 'number' || Number.isNaN(el)) return PARSE_FAIL;
            out[i] = el;
          }
          return out;
        },
        acceptsUndefined: false,
        mayNormalize: false,
      };
    }
    if (elem.primitiveTag === 'boolean') {
      return {
        parse: (v) => {
          if (!Array.isArray(v)) return PARSE_FAIL;
          const len = v.length;
          const out = new Array<boolean>(len);
          for (let i = 0; i < len; i++) {
            const el = v[i];
            if (typeof el !== 'boolean') return PARSE_FAIL;
            out[i] = el;
          }
          return out;
        },
        acceptsUndefined: false,
        mayNormalize: false,
      };
    }
  }

  const elemParse = elem.parse;
  const guardSparse = elem.acceptsUndefined;

  if (!hasLengthBounds && !guardSparse) {
    return {
      parse: (v) => {
        if (!Array.isArray(v)) return PARSE_FAIL;
        const len = v.length;
        const out = new Array<unknown>(len);
        for (let i = 0; i < len; i++) {
          const parsed = elemParse(v[i]);
          if (parsed === PARSE_FAIL) return PARSE_FAIL;
          out[i] = parsed;
        }
        return out;
      },
      acceptsUndefined: false,
      mayNormalize,
    };
  }

  return {
    parse: (v) => {
      if (!Array.isArray(v)) return PARSE_FAIL;
      const len = v.length;
      if (minLen !== undefined && len < minLen) return PARSE_FAIL;
      if (maxLen !== undefined && len > maxLen) return PARSE_FAIL;
      if (exactLen !== undefined && len !== exactLen) return PARSE_FAIL;
      const out = new Array<unknown>(len);
      for (let i = 0; i < len; i++) {
        const el = v[i];
        if (guardSparse && el === undefined && !(i in v)) return PARSE_FAIL;
        const parsed = elemParse(el);
        if (parsed === PARSE_FAIL) return PARSE_FAIL;
        out[i] = parsed;
      }
      return out;
    },
    acceptsUndefined: false,
    mayNormalize,
  };
}

function compileTuple(def: ZodDefLike, depth: number, seen: Set<object>): CompiledNode | null {
  if (def.rest !== null && def.rest !== undefined) return null;
  if (!Array.isArray(def.items)) return null;

  const items: CompiledNode[] = [];
  let mayNormalize = false;
  for (let i = 0; i < def.items.length; i++) {
    const itemSchema = def.items[i];
    if (!itemSchema) return null;
    const compiled = compileNode(itemSchema, depth + 1, seen);
    if (!compiled) return null;
    items.push(compiled);
    if (compiled.mayNormalize || compiled.acceptsUndefined) {
      mayNormalize = true;
    }
  }

  const len = items.length;
  const parsers = items.map((c) => c.parse);
  const sparseFlags = items.map((c) => c.acceptsUndefined);

  return {
    parse: (v) => {
      if (!Array.isArray(v) || v.length !== len) return PARSE_FAIL;
      const out = new Array<unknown>(len);
      for (let i = 0; i < len; i++) {
        const el = v[i];
        if (sparseFlags[i] && el === undefined && !(i in v)) return PARSE_FAIL;
        const fn = parsers[i];
        if (!fn) return PARSE_FAIL;
        const parsed = fn(el);
        if (parsed === PARSE_FAIL) return PARSE_FAIL;
        out[i] = parsed;
      }
      return out;
    },
    acceptsUndefined: false,
    mayNormalize,
  };
}

// ── Object Compilation ──

interface CompiledField {
  key: string;
  parse: FastParseFn;
  acceptsUndefined: boolean;
  primKind: 0 | 1 | 2 | 3;
}

function toPrimKind(tag: 'string' | 'number' | 'boolean' | undefined): 0 | 1 | 2 | 3 {
  if (tag === 'string') return 1;
  if (tag === 'number') return 2;
  if (tag === 'boolean') return 3;
  return 0;
}

function buildAllRequiredStripObjectParser(fields: readonly CompiledField[]): FastParseFn {
  const len = fields.length;
  if (len === 0) {
    return (v) => (isPlainObject(v) ? {} : PARSE_FAIL);
  }

  const keys = fields.map((f) => f.key);
  const parsers = fields.map((f) => f.parse);
  const kinds = fields.map((f) => f.primKind);

  return (v) => {
    if (!isPlainObject(v)) return PARSE_FAIL;
    const out: Record<string, unknown> = {};
    for (let i = 0; i < len; i++) {
      const k = keys[i] as string;
      const val = v[k];
      const kind = kinds[i];
      if (kind === 1) {
        if (typeof val !== 'string') return PARSE_FAIL;
        out[k] = val;
      } else if (kind === 2) {
        if (typeof val !== 'number' || Number.isNaN(val)) return PARSE_FAIL;
        out[k] = val;
      } else if (kind === 3) {
        if (typeof val !== 'boolean') return PARSE_FAIL;
        out[k] = val;
      } else {
        const fn = parsers[i] as FastParseFn;
        const parsed = fn(val);
        if (parsed === PARSE_FAIL) return PARSE_FAIL;
        out[k] = parsed;
      }
    }
    return out;
  };
}

function buildGeneralObjectParser(
  fields: readonly CompiledField[],
  unknownKeys: 'strip' | 'strict' | 'passthrough',
): FastParseFn {
  const len = fields.length;
  const keys = fields.map((f) => f.key);
  const parsers = fields.map((f) => f.parse);
  const kinds = fields.map((f) => f.primKind);
  const acceptsUndef = fields.map((f) => f.acceptsUndefined);
  const keySet = unknownKeys === 'strip' ? null : new Set<string>(keys);

  return (v) => {
    if (!isPlainObject(v)) return PARSE_FAIL;
    if (unknownKeys === 'strict' && keySet !== null) {
      for (const k in v) {
        if (!keySet.has(k)) return PARSE_FAIL;
      }
    }

    const out: Record<string, unknown> = {};
    for (let i = 0; i < len; i++) {
      const k = keys[i] as string;
      const val = v[k];
      if (acceptsUndef[i]) {
        const fn = parsers[i] as FastParseFn;
        const parsed = fn(val);
        if (parsed === PARSE_FAIL) return PARSE_FAIL;
        if (parsed !== undefined || hasOwn(v, k)) {
          out[k] = parsed;
        }
      } else {
        const kind = kinds[i];
        if (kind === 1) {
          if (typeof val !== 'string') return PARSE_FAIL;
          out[k] = val;
        } else if (kind === 2) {
          if (typeof val !== 'number' || Number.isNaN(val)) return PARSE_FAIL;
          out[k] = val;
        } else if (kind === 3) {
          if (typeof val !== 'boolean') return PARSE_FAIL;
          out[k] = val;
        } else {
          const fn = parsers[i] as FastParseFn;
          const parsed = fn(val);
          if (parsed === PARSE_FAIL) return PARSE_FAIL;
          out[k] = parsed;
        }
      }
    }

    if (unknownKeys === 'passthrough' && keySet !== null) {
      for (const k in v) {
        if (keySet.has(k)) continue;
        if (k === '__proto__') return PARSE_FAIL;
        const extra = v[k];
        if (extra === undefined) {
          // Zod passthrough omits unknown keys whose value is undefined
          continue;
        }
        out[k] = extra;
      }
    }

    return out;
  };
}

function compileObject(def: ZodDefLike, depth: number, seen: Set<object>): CompiledNode | null {
  if (typeof def.shape !== 'function') return null;

  // Custom catchall schemas delegate to Zod
  const catchallDef = def.catchall?._def as ZodDefLike | undefined;
  if (!catchallDef || catchallDef.typeName !== 'ZodNever') {
    return null;
  }

  const unknownKeys = def.unknownKeys;
  if (unknownKeys !== 'strip' && unknownKeys !== 'strict' && unknownKeys !== 'passthrough') {
    return null;
  }

  const shape = def.shape();
  const shapeKeys = Object.keys(shape);
  const fields: CompiledField[] = [];
  const fieldSchemas: unknown[] = [];
  let hasOptional = false;

  for (let i = 0; i < shapeKeys.length; i++) {
    const key = shapeKeys[i];
    if (key === undefined || isUnsafeObjectKey(key)) return null;
    // A getter may return another schema on every parse; Zod reads it each time.
    const descriptor = Object.getOwnPropertyDescriptor(shape, key);
    if (!descriptor || !('value' in descriptor)) return null;
    const fieldSchema = shape[key];
    if (!fieldSchema) return null;
    fieldSchemas.push(fieldSchema);
    const compiled = compileNode(fieldSchema, depth + 1, seen);
    if (!compiled) return null;
    if (compiled.acceptsUndefined) hasOptional = true;
    fields.push({
      key,
      parse: compiled.parse,
      acceptsUndefined: compiled.acceptsUndefined,
      primKind: toPrimKind(compiled.primitiveTag),
    });
  }

  const parseFields =
    unknownKeys === 'strip' && !hasOptional
      ? buildAllRequiredStripObjectParser(fields)
      : buildGeneralObjectParser(fields, unknownKeys);
  const fieldCount = shapeKeys.length;
  const parse: FastParseFn = (v) => {
    // A field replaced on the live shape since compilation: let Zod decide.
    for (let i = 0; i < fieldCount; i++) {
      if (shape[shapeKeys[i] as string] !== fieldSchemas[i]) return PARSE_FAIL;
    }
    return parseFields(v);
  };

  return {
    parse,
    acceptsUndefined: false,
    // Zod accepts class instances / null-proto objects, so any ZodObject may
    // conservatively fall back on a Zod-valid input.
    mayNormalize: true,
  };
}

// ── Record Compilation ──

function compileRecord(def: ZodDefLike, depth: number, seen: Set<object>): CompiledNode | null {
  if (!def.keyType || !def.valueType) return null;
  const keyDef = def.keyType._def as ZodDefLike | undefined;
  if (!keyDef || keyDef.typeName !== 'ZodString' || keyDef.coerce === true) {
    return null;
  }
  const compiledKey = compileString(keyDef);
  if (!compiledKey) return null;
  const compiledVal = compileNode(def.valueType, depth + 1, seen);
  if (!compiledVal) return null;

  const keyIsPlainString = compiledKey.primitiveTag === 'string';
  const keyParse = compiledKey.parse;
  const valParse = compiledVal.parse;

  return {
    parse: (v) => {
      if (!isPlainObject(v)) return PARSE_FAIL;
      const out: Record<string, unknown> = {};
      for (const k in v) {
        if (k === '__proto__') return PARSE_FAIL;
        if (!keyIsPlainString && keyParse(k) === PARSE_FAIL) return PARSE_FAIL;
        const parsed = valParse(v[k]);
        if (parsed === PARSE_FAIL) return PARSE_FAIL;
        out[k] = parsed;
      }
      return out;
    },
    acceptsUndefined: false,
    mayNormalize: true,
  };
}

// ── DiscriminatedUnion & Union Compilation ──

function compileDiscriminatedUnion(
  def: ZodDefLike,
  depth: number,
  seen: Set<object>,
): CompiledNode | null {
  const discriminator = def.discriminator;
  if (typeof discriminator !== 'string' || isUnsafeObjectKey(discriminator)) {
    return null;
  }
  const optionsMap = def.optionsMap;
  if (!(optionsMap instanceof Map) || optionsMap.size === 0) {
    return null;
  }

  const branchBySchema = new Map<z.ZodTypeAny, CompiledNode>();
  const branchMap = new Map<unknown, FastParseFn>();

  for (const [discVal, optionSchema] of optionsMap.entries()) {
    let compiled = branchBySchema.get(optionSchema);
    if (!compiled) {
      const node = compileNode(optionSchema, depth + 1, seen);
      if (!node) return null;
      compiled = node;
      branchBySchema.set(optionSchema, compiled);
    }
    branchMap.set(discVal, compiled.parse);
  }

  return {
    parse: (v) => {
      if (!isPlainObject(v)) return PARSE_FAIL;
      if (lookupGetter.call(v, discriminator) !== undefined) return PARSE_FAIL;
      const branch = branchMap.get(v[discriminator]);
      return branch ? branch(v) : PARSE_FAIL;
    },
    acceptsUndefined: false,
    mayNormalize: true,
  };
}

function compileUnion(def: ZodDefLike, depth: number, seen: Set<object>): CompiledNode | null {
  const options = def.options;
  if (!Array.isArray(options) || options.length === 0 || options.length > MAX_UNION_OPTIONS) {
    return null;
  }

  const compiled: CompiledNode[] = [];
  let acceptsUndefined = false;

  for (let i = 0; i < options.length; i++) {
    const opt = options[i];
    if (!opt) return null;
    const node = compileNode(opt, depth + 1, seen);
    if (!node) return null;
    // Soundness guard: non-last branches must never conservatively reject a Zod-valid
    // value, otherwise the fast path could fall through to a later branch that Zod
    // would never reach (e.g. an object branch before a wider object/any branch).
    if (i < options.length - 1 && node.mayNormalize) {
      return null;
    }
    if (node.acceptsUndefined) acceptsUndefined = true;
    compiled.push(node);
  }

  const last = compiled[compiled.length - 1];
  const mayNormalize = last ? last.mayNormalize : false;

  if (compiled.length === 1) {
    const c0 = compiled[0];
    if (!c0) return null;
    return c0;
  }
  if (compiled.length === 2) {
    const c0 = compiled[0];
    const c1 = compiled[1];
    if (!c0 || !c1) return null;
    const f0 = c0.parse;
    const f1 = c1.parse;
    return {
      parse: (v) => {
        const r0 = f0(v);
        return r0 !== PARSE_FAIL ? r0 : f1(v);
      },
      acceptsUndefined,
      mayNormalize,
    };
  }
  if (compiled.length === 3) {
    const c0 = compiled[0];
    const c1 = compiled[1];
    const c2 = compiled[2];
    if (!c0 || !c1 || !c2) return null;
    const f0 = c0.parse;
    const f1 = c1.parse;
    const f2 = c2.parse;
    return {
      parse: (v) => {
        const r0 = f0(v);
        if (r0 !== PARSE_FAIL) return r0;
        const r1 = f1(v);
        return r1 !== PARSE_FAIL ? r1 : f2(v);
      },
      acceptsUndefined,
      mayNormalize,
    };
  }

  const parsers = compiled.map((c) => c.parse);
  return {
    parse: (v) => {
      for (let i = 0; i < parsers.length; i++) {
        const fn = parsers[i];
        if (!fn) continue;
        const res = fn(v);
        if (res !== PARSE_FAIL) return res;
      }
      return PARSE_FAIL;
    },
    acceptsUndefined,
    mayNormalize,
  };
}

// ── Recursive AST Compiler ──

function compileNode(schema: z.ZodTypeAny, depth: number, seen: Set<object>): CompiledNode | null {
  if (depth > MAX_COMPILE_DEPTH) return null;
  if (typeof schema !== 'object' || schema === null || !('_def' in schema)) {
    return null;
  }
  if (seen.has(schema)) return null;

  const def = schema._def as ZodDefLike | undefined;
  if (!def || typeof def.typeName !== 'string') return null;

  seen.add(schema);
  try {
    switch (def.typeName) {
      case 'ZodString':
        return compileString(def);
      case 'ZodNumber':
        return compileNumber(def);
      case 'ZodBoolean':
        if (def.coerce === true) return null;
        return {
          parse: parsePlainBoolean,
          acceptsUndefined: false,
          mayNormalize: false,
          primitiveTag: 'boolean',
        };
      case 'ZodNull':
        return { parse: parseNull, acceptsUndefined: false, mayNormalize: false };
      case 'ZodUndefined':
      case 'ZodVoid':
        return { parse: parseUndefined, acceptsUndefined: true, mayNormalize: false };
      case 'ZodAny':
      case 'ZodUnknown':
        return { parse: parsePassthrough, acceptsUndefined: true, mayNormalize: false };
      case 'ZodNever':
        return { parse: parseNever, acceptsUndefined: false, mayNormalize: false };
      case 'ZodLiteral':
        return compileLiteral(def);
      case 'ZodEnum':
        return compileEnum(def);
      case 'ZodNativeEnum':
        return compileNativeEnum(def);
      case 'ZodOptional': {
        if (!def.innerType) return null;
        const inner = compileNode(def.innerType, depth + 1, seen);
        if (!inner) return null;
        const innerParse = inner.parse;
        return {
          parse: (v) => (v === undefined ? undefined : innerParse(v)),
          acceptsUndefined: true,
          mayNormalize: inner.mayNormalize,
        };
      }
      case 'ZodNullable': {
        if (!def.innerType) return null;
        const inner = compileNode(def.innerType, depth + 1, seen);
        if (!inner) return null;
        const innerParse = inner.parse;
        return {
          parse: (v) => (v === null ? null : innerParse(v)),
          acceptsUndefined: inner.acceptsUndefined,
          mayNormalize: inner.mayNormalize,
        };
      }
      case 'ZodArray':
        return compileArray(def, depth, seen);
      case 'ZodTuple':
        return compileTuple(def, depth, seen);
      case 'ZodObject':
        return compileObject(def, depth, seen);
      case 'ZodRecord':
        return compileRecord(def, depth, seen);
      case 'ZodDiscriminatedUnion':
        return compileDiscriminatedUnion(def, depth, seen);
      case 'ZodUnion':
        return compileUnion(def, depth, seen);
      default:
        // Ineligible: ZodEffects (.transform/.refine/.superRefine), ZodDefault,
        // ZodCatch, ZodDate, ZodBigInt, ZodPipeline, ZodLazy, ZodNaN, ZodBranded,
        // ZodReadonly, ZodPromise, ZodFunction, ZodSymbol, ZodMap, ZodSet,
        // ZodIntersection, or custom types.
        return null;
    }
  } finally {
    seen.delete(schema);
  }
}

/**
 * Compile (or retrieve from cache) a fast single-pass validating parser for
 * `schema`, or `null` if the schema is ineligible and must use `schema.safeParse`.
 */
export function getFastValidator(schema: z.ZodTypeAny): FastParseFn | null {
  if (typeof schema !== 'object' || schema === null) return null;
  const cached = validatorCache.get(schema);
  if (cached !== undefined) return cached;

  const compiled = compileNode(schema, 0, new Set<object>());
  const fn = compiled ? compiled.parse : null;
  validatorCache.set(schema, fn);
  return fn;
}

function isStockSafeParse(schema: object): boolean {
  const sp = (schema as { safeParse?: unknown }).safeParse;
  // ZodType's constructor binds `this.safeParse = this.safeParse.bind(this)`
  // (a native bound function has `name === 'bound safeParse'` and no `.prototype`).
  // Spies (`vi.spyOn`) and custom overrides fail this check and delegate to Zod.
  return typeof sp === 'function' && sp.name === 'bound safeParse' && !('prototype' in sp);
}

/**
 * Fast-path drop-in replacement for `schema.safeParse(value)`.
 *
 * For eligible Zod schemas, validates `value` and constructs fresh copies of
 * objects, arrays, tuples, and records in a single pass (matching Zod 3's
 * container-copy semantics without allocating intermediate parse contexts).
 * Falls back to `schema.safeParse(value)` on ineligible schemas, spied
 * `safeParse` methods, validation errors, or edge-case inputs so results and
 * Zod error issues are identical.
 */
export function fastSafeParse<T extends z.ZodTypeAny>(
  schema: T,
  value: unknown,
): z.SafeParseReturnType<z.input<T>, z.output<T>> {
  if (typeof schema === 'object' && schema !== null && !isStockSafeParse(schema)) {
    return schema.safeParse(value);
  }
  const fastParse = getFastValidator(schema);
  if (fastParse) {
    const parsed = fastParse(value);
    if (parsed !== PARSE_FAIL) {
      return { success: true, data: parsed as z.output<T> };
    }
  }
  return schema.safeParse(value);
}
