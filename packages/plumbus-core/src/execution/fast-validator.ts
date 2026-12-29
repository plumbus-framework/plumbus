import type { z } from 'zod';

/**
 * Pure, non-mutating predicate compiled from an eligible Zod schema AST.
 *
 * Contract:
 * - Returning `true` guarantees that `schema.safeParse(value)` would succeed
 *   AND return a value structurally identical to `value` (no defaults, coercions,
 *   transforms, unknown-key stripping, or prototype/sparse-array normalization).
 * - Returning `false` does NOT necessarily mean `value` is invalid — it signals
 *   that `fastSafeParse` must delegate to `schema.safeParse(value)` to produce
 *   exact Zod error issues, strip unknown keys, or normalize edge-case inputs.
 */
export type FastCheckFn = (value: unknown) => boolean;

interface CompiledNode {
  check: FastCheckFn;
  /** True iff `check(undefined)` is guaranteed to return `true`. */
  acceptsUndefined: boolean;
  /**
   * True iff there exists any input that Zod accepts (with normalization/stripping)
   * where `check(value)` conservatively returns `false`. Used to keep `ZodUnion`
   * branch ordering 100% sound (non-last union branches must have `mayNormalize === false`).
   */
  mayNormalize: boolean;
  /** Optional primitive kind tag for specialized tight array loops. */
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
const MAX_COMPILE_DEPTH = 128;
const MAX_UNION_OPTIONS = 16;

const validatorCache = new WeakMap<object, FastCheckFn | null>();

// ── Shared Primitive Predicates ──

function isPlainString(v: unknown): boolean {
  return typeof v === 'string';
}

function isPlainNumber(v: unknown): boolean {
  return typeof v === 'number' && !Number.isNaN(v);
}

function isPlainBoolean(v: unknown): boolean {
  return typeof v === 'boolean';
}

function isNull(v: unknown): boolean {
  return v === null;
}

function isUndefined(v: unknown): boolean {
  return v === undefined;
}

function alwaysTrue(): boolean {
  return true;
}

function alwaysFalse(): boolean {
  return false;
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && Object.getPrototypeOf(v) === OBJECT_PROTOTYPE;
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
      check: isPlainString,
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
      check: (v) => typeof v === 'string' && p0(v),
      acceptsUndefined: false,
      mayNormalize: false,
    };
  }
  if (predicates.length === 2) {
    const p0 = predicates[0];
    const p1 = predicates[1];
    if (!p0 || !p1) return null;
    return {
      check: (v) => typeof v === 'string' && p0(v) && p1(v),
      acceptsUndefined: false,
      mayNormalize: false,
    };
  }

  return {
    check: (v) => {
      if (typeof v !== 'string') return false;
      for (let i = 0; i < predicates.length; i++) {
        const pred = predicates[i];
        if (pred && !pred(v)) return false;
      }
      return true;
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
      check: isPlainNumber,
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
      check: (v) => typeof v === 'number' && !Number.isNaN(v) && p0(v),
      acceptsUndefined: false,
      mayNormalize: false,
    };
  }
  if (predicates.length === 2) {
    const p0 = predicates[0];
    const p1 = predicates[1];
    if (!p0 || !p1) return null;
    return {
      check: (v) => typeof v === 'number' && !Number.isNaN(v) && p0(v) && p1(v),
      acceptsUndefined: false,
      mayNormalize: false,
    };
  }

  return {
    check: (v) => {
      if (typeof v !== 'number' || Number.isNaN(v)) return false;
      for (let i = 0; i < predicates.length; i++) {
        const pred = predicates[i];
        if (pred && !pred(v)) return false;
      }
      return true;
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
    return { check: alwaysFalse, acceptsUndefined: false, mayNormalize: false };
  }
  return {
    check: (v) => v === expected,
    acceptsUndefined: expected === undefined,
    mayNormalize: false,
  };
}

function compileEnum(def: ZodDefLike): CompiledNode | null {
  if (!Array.isArray(def.values)) return null;
  const values = def.values;
  if (values.length === 0) {
    return { check: alwaysFalse, acceptsUndefined: false, mayNormalize: false };
  }
  if (values.length === 1) {
    const only = values[0];
    return { check: (v) => v === only, acceptsUndefined: false, mayNormalize: false };
  }
  const set = new Set<unknown>(values);
  return {
    check: (v) => typeof v === 'string' && set.has(v),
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
    check: (v) => (typeof v === 'string' || typeof v === 'number') && set.has(v),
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
        check: (v) => {
          if (!Array.isArray(v)) return false;
          for (let i = 0, len = v.length; i < len; i++) {
            if (typeof v[i] !== 'string') return false;
          }
          return true;
        },
        acceptsUndefined: false,
        mayNormalize: false,
      };
    }
    if (elem.primitiveTag === 'number') {
      return {
        check: (v) => {
          if (!Array.isArray(v)) return false;
          for (let i = 0, len = v.length; i < len; i++) {
            const el = v[i];
            if (typeof el !== 'number' || Number.isNaN(el)) return false;
          }
          return true;
        },
        acceptsUndefined: false,
        mayNormalize: false,
      };
    }
    if (elem.primitiveTag === 'boolean') {
      return {
        check: (v) => {
          if (!Array.isArray(v)) return false;
          for (let i = 0, len = v.length; i < len; i++) {
            if (typeof v[i] !== 'boolean') return false;
          }
          return true;
        },
        acceptsUndefined: false,
        mayNormalize: false,
      };
    }
  }

  const elemCheck = elem.check;
  const guardSparse = elem.acceptsUndefined;

  if (!hasLengthBounds && !guardSparse) {
    return {
      check: (v) => {
        if (!Array.isArray(v)) return false;
        for (let i = 0, len = v.length; i < len; i++) {
          if (!elemCheck(v[i])) return false;
        }
        return true;
      },
      acceptsUndefined: false,
      mayNormalize,
    };
  }

  return {
    check: (v) => {
      if (!Array.isArray(v)) return false;
      const len = v.length;
      if (minLen !== undefined && len < minLen) return false;
      if (maxLen !== undefined && len > maxLen) return false;
      if (exactLen !== undefined && len !== exactLen) return false;
      for (let i = 0; i < len; i++) {
        const el = v[i];
        if (guardSparse && el === undefined && !(i in v)) return false;
        if (!elemCheck(el)) return false;
      }
      return true;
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
  const checks = items.map((c) => c.check);
  const sparseFlags = items.map((c) => c.acceptsUndefined);

  return {
    check: (v) => {
      if (!Array.isArray(v) || v.length !== len) return false;
      for (let i = 0; i < len; i++) {
        const el = v[i];
        if (sparseFlags[i] && el === undefined && !(i in v)) return false;
        const fn = checks[i];
        if (fn && !fn(el)) return false;
      }
      return true;
    },
    acceptsUndefined: false,
    mayNormalize,
  };
}

// ── Object Compilation ──

interface CompiledField {
  key: string;
  check: FastCheckFn;
  acceptsUndefined: boolean;
}

function buildAllRequiredExactObjectCheck(fields: readonly CompiledField[]): FastCheckFn {
  const len = fields.length;

  if (len === 0) {
    return (v) => {
      if (!isPlainObject(v)) return false;
      for (const _ in v) return false;
      return true;
    };
  }

  if (len === 1) {
    const f0 = fields[0];
    if (f0) {
      const k0 = f0.key;
      const c0 = f0.check;
      return (v) => {
        if (!isPlainObject(v)) return false;
        if (!c0(v[k0])) return false;
        let count = 0;
        for (const k in v) {
          if (k !== k0) return false;
          count++;
        }
        return count === 1;
      };
    }
  }

  if (len === 2) {
    const f0 = fields[0];
    const f1 = fields[1];
    if (f0 && f1) {
      const k0 = f0.key;
      const k1 = f1.key;
      const c0 = f0.check;
      const c1 = f1.check;
      return (v) => {
        if (!isPlainObject(v)) return false;
        if (!c0(v[k0]) || !c1(v[k1])) return false;
        let count = 0;
        for (const k in v) {
          if (k !== k0 && k !== k1) return false;
          count++;
        }
        return count === 2;
      };
    }
  }

  if (len === 3) {
    const f0 = fields[0];
    const f1 = fields[1];
    const f2 = fields[2];
    if (f0 && f1 && f2) {
      const k0 = f0.key;
      const k1 = f1.key;
      const k2 = f2.key;
      const c0 = f0.check;
      const c1 = f1.check;
      const c2 = f2.check;
      return (v) => {
        if (!isPlainObject(v)) return false;
        if (!c0(v[k0]) || !c1(v[k1]) || !c2(v[k2])) return false;
        let count = 0;
        for (const k in v) {
          if (k !== k0 && k !== k1 && k !== k2) return false;
          count++;
        }
        return count === 3;
      };
    }
  }

  if (len === 4) {
    const f0 = fields[0];
    const f1 = fields[1];
    const f2 = fields[2];
    const f3 = fields[3];
    if (f0 && f1 && f2 && f3) {
      const k0 = f0.key;
      const k1 = f1.key;
      const k2 = f2.key;
      const k3 = f3.key;
      const c0 = f0.check;
      const c1 = f1.check;
      const c2 = f2.check;
      const c3 = f3.check;
      return (v) => {
        if (!isPlainObject(v)) return false;
        if (!c0(v[k0]) || !c1(v[k1]) || !c2(v[k2]) || !c3(v[k3])) return false;
        let count = 0;
        for (const k in v) {
          if (k !== k0 && k !== k1 && k !== k2 && k !== k3) return false;
          count++;
        }
        return count === 4;
      };
    }
  }

  if (len === 5) {
    const [f0, f1, f2, f3, f4] = fields;
    if (f0 && f1 && f2 && f3 && f4) {
      const { key: k0, check: c0 } = f0;
      const { key: k1, check: c1 } = f1;
      const { key: k2, check: c2 } = f2;
      const { key: k3, check: c3 } = f3;
      const { key: k4, check: c4 } = f4;
      return (v) => {
        if (!isPlainObject(v)) return false;
        if (!c0(v[k0]) || !c1(v[k1]) || !c2(v[k2]) || !c3(v[k3]) || !c4(v[k4])) return false;
        let count = 0;
        for (const k in v) {
          if (k !== k0 && k !== k1 && k !== k2 && k !== k3 && k !== k4) return false;
          count++;
        }
        return count === 5;
      };
    }
  }

  if (len === 6) {
    const [f0, f1, f2, f3, f4, f5] = fields;
    if (f0 && f1 && f2 && f3 && f4 && f5) {
      const { key: k0, check: c0 } = f0;
      const { key: k1, check: c1 } = f1;
      const { key: k2, check: c2 } = f2;
      const { key: k3, check: c3 } = f3;
      const { key: k4, check: c4 } = f4;
      const { key: k5, check: c5 } = f5;
      return (v) => {
        if (!isPlainObject(v)) return false;
        if (!c0(v[k0]) || !c1(v[k1]) || !c2(v[k2]) || !c3(v[k3]) || !c4(v[k4]) || !c5(v[k5])) {
          return false;
        }
        let count = 0;
        for (const k in v) {
          if (k !== k0 && k !== k1 && k !== k2 && k !== k3 && k !== k4 && k !== k5) return false;
          count++;
        }
        return count === 6;
      };
    }
  }

  if (len === 7) {
    const [f0, f1, f2, f3, f4, f5, f6] = fields;
    if (f0 && f1 && f2 && f3 && f4 && f5 && f6) {
      const { key: k0, check: c0 } = f0;
      const { key: k1, check: c1 } = f1;
      const { key: k2, check: c2 } = f2;
      const { key: k3, check: c3 } = f3;
      const { key: k4, check: c4 } = f4;
      const { key: k5, check: c5 } = f5;
      const { key: k6, check: c6 } = f6;
      return (v) => {
        if (!isPlainObject(v)) return false;
        if (
          !c0(v[k0]) ||
          !c1(v[k1]) ||
          !c2(v[k2]) ||
          !c3(v[k3]) ||
          !c4(v[k4]) ||
          !c5(v[k5]) ||
          !c6(v[k6])
        ) {
          return false;
        }
        let count = 0;
        for (const k in v) {
          if (k !== k0 && k !== k1 && k !== k2 && k !== k3 && k !== k4 && k !== k5 && k !== k6) {
            return false;
          }
          count++;
        }
        return count === 7;
      };
    }
  }

  if (len === 8) {
    const [f0, f1, f2, f3, f4, f5, f6, f7] = fields;
    if (f0 && f1 && f2 && f3 && f4 && f5 && f6 && f7) {
      const { key: k0, check: c0 } = f0;
      const { key: k1, check: c1 } = f1;
      const { key: k2, check: c2 } = f2;
      const { key: k3, check: c3 } = f3;
      const { key: k4, check: c4 } = f4;
      const { key: k5, check: c5 } = f5;
      const { key: k6, check: c6 } = f6;
      const { key: k7, check: c7 } = f7;
      return (v) => {
        if (!isPlainObject(v)) return false;
        if (
          !c0(v[k0]) ||
          !c1(v[k1]) ||
          !c2(v[k2]) ||
          !c3(v[k3]) ||
          !c4(v[k4]) ||
          !c5(v[k5]) ||
          !c6(v[k6]) ||
          !c7(v[k7])
        ) {
          return false;
        }
        let count = 0;
        for (const k in v) {
          if (
            k !== k0 &&
            k !== k1 &&
            k !== k2 &&
            k !== k3 &&
            k !== k4 &&
            k !== k5 &&
            k !== k6 &&
            k !== k7
          ) {
            return false;
          }
          count++;
        }
        return count === 8;
      };
    }
  }

  const keySet = new Set<string>(fields.map((f) => f.key));
  const keys = fields.map((f) => f.key);
  const checks = fields.map((f) => f.check);
  return (v) => {
    if (!isPlainObject(v)) return false;
    for (let i = 0; i < len; i++) {
      const k = keys[i];
      const fn = checks[i];
      if (k === undefined || !fn || !fn(v[k])) return false;
    }
    let count = 0;
    for (const k in v) {
      if (!keySet.has(k)) return false;
      count++;
    }
    return count === len;
  };
}

function buildMixedExactObjectCheck(fields: readonly CompiledField[]): FastCheckFn {
  const reqFields: CompiledField[] = [];
  const optFields: CompiledField[] = [];
  for (let i = 0; i < fields.length; i++) {
    const f = fields[i];
    if (!f) continue;
    if (f.acceptsUndefined) {
      optFields.push(f);
    } else {
      reqFields.push(f);
    }
  }

  const reqKeys = reqFields.map((f) => f.key);
  const reqChecks = reqFields.map((f) => f.check);
  const reqLen = reqKeys.length;
  const optKeys = optFields.map((f) => f.key);
  const optChecks = optFields.map((f) => f.check);
  const optLen = optKeys.length;

  const totalDeclared = fields.length;
  const keySet = totalDeclared > 4 ? new Set<string>(fields.map((f) => f.key)) : null;

  // Fast inline key check for small objects (<= 4 fields) without Set lookup overhead
  const k0 = fields[0]?.key;
  const k1 = fields[1]?.key;
  const k2 = fields[2]?.key;
  const k3 = fields[3]?.key;

  return (v) => {
    if (!isPlainObject(v)) return false;
    for (let i = 0; i < reqLen; i++) {
      const k = reqKeys[i];
      const fn = reqChecks[i];
      if (k === undefined || !fn || !fn(v[k])) return false;
    }
    let knownCount = reqLen;
    for (let i = 0; i < optLen; i++) {
      const k = optKeys[i];
      const fn = optChecks[i];
      if (k === undefined || !fn) return false;
      const val = v[k];
      if (val !== undefined) {
        if (!fn(val)) return false;
        knownCount++;
      } else if (hasOwn(v, k)) {
        knownCount++;
      }
    }
    let count = 0;
    if (keySet !== null) {
      for (const k in v) {
        if (!keySet.has(k)) return false;
        count++;
      }
    } else {
      for (const k in v) {
        if (k !== k0 && k !== k1 && k !== k2 && k !== k3) return false;
        count++;
      }
    }
    return count === knownCount;
  };
}

function buildPassthroughObjectCheck(fields: readonly CompiledField[]): FastCheckFn {
  const keys = fields.map((f) => f.key);
  const checks = fields.map((f) => f.check);
  const acceptsUndef = fields.map((f) => f.acceptsUndefined);
  const keySet = new Set<string>(keys);
  const len = keys.length;
  return (v) => {
    if (!isPlainObject(v)) return false;
    let knownCount = 0;
    for (let i = 0; i < len; i++) {
      const k = keys[i];
      const fn = checks[i];
      if (k === undefined || !fn) return false;
      const val = v[k];
      if (acceptsUndef[i]) {
        if (val !== undefined) {
          if (!fn(val)) return false;
          knownCount++;
        } else if (hasOwn(v, k)) {
          knownCount++;
        }
      } else {
        if (!fn(val)) return false;
        knownCount++;
      }
    }
    let seenKnown = 0;
    for (const k in v) {
      if (k === '__proto__') return false;
      if (k === 'then' && typeof v.then === 'function' && typeof v.catch === 'function') {
        return false;
      }
      if (keySet.has(k)) {
        seenKnown++;
      } else if (v[k] === undefined) {
        // Zod passthrough omits unknown keys whose value is undefined
        return false;
      }
    }
    return seenKnown === knownCount;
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
  let hasOptional = false;

  for (let i = 0; i < shapeKeys.length; i++) {
    const key = shapeKeys[i];
    if (key === undefined || isUnsafeObjectKey(key)) return null;
    const fieldSchema = shape[key];
    if (!fieldSchema) return null;
    const compiled = compileNode(fieldSchema, depth + 1, seen);
    if (!compiled) return null;
    if (compiled.acceptsUndefined) hasOptional = true;
    fields.push({
      key,
      check: compiled.check,
      acceptsUndefined: compiled.acceptsUndefined,
    });
  }

  const check =
    unknownKeys === 'passthrough'
      ? buildPassthroughObjectCheck(fields)
      : hasOptional
        ? buildMixedExactObjectCheck(fields)
        : buildAllRequiredExactObjectCheck(fields);

  return {
    check,
    acceptsUndefined: false,
    // Zod accepts class instances / null-proto objects and strips unknown keys in strip mode,
    // so any ZodObject may conservatively fall back on a Zod-valid input.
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
  const keyCheck = compiledKey.check;
  const valCheck = compiledVal.check;

  return {
    check: (v) => {
      if (!isPlainObject(v)) return false;
      for (const k in v) {
        if (k === '__proto__') return false;
        if (k === 'then' && typeof v.then === 'function' && typeof v.catch === 'function') {
          return false;
        }
        if (!keyIsPlainString && !keyCheck(k)) return false;
        if (!valCheck(v[k])) return false;
      }
      return true;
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
  const branchMap = new Map<unknown, FastCheckFn>();

  for (const [discVal, optionSchema] of optionsMap.entries()) {
    let compiled = branchBySchema.get(optionSchema);
    if (!compiled) {
      const node = compileNode(optionSchema, depth + 1, seen);
      if (!node) return null;
      compiled = node;
      branchBySchema.set(optionSchema, compiled);
    }
    branchMap.set(discVal, compiled.check);
  }

  return {
    check: (v) => {
      if (!isPlainObject(v)) return false;
      const branch = branchMap.get(v[discriminator]);
      return branch?.(v) === true;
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
    // value, otherwise the fast check could fall through to a later branch that Zod
    // would never reach (e.g. stripping object branch before wider object/any branch).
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
    const f0 = c0.check;
    const f1 = c1.check;
    return {
      check: (v) => f0(v) || f1(v),
      acceptsUndefined,
      mayNormalize,
    };
  }
  if (compiled.length === 3) {
    const c0 = compiled[0];
    const c1 = compiled[1];
    const c2 = compiled[2];
    if (!c0 || !c1 || !c2) return null;
    const f0 = c0.check;
    const f1 = c1.check;
    const f2 = c2.check;
    return {
      check: (v) => f0(v) || f1(v) || f2(v),
      acceptsUndefined,
      mayNormalize,
    };
  }

  const checks = compiled.map((c) => c.check);
  return {
    check: (v) => {
      for (let i = 0; i < checks.length; i++) {
        const fn = checks[i];
        if (fn?.(v)) return true;
      }
      return false;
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
          check: isPlainBoolean,
          acceptsUndefined: false,
          mayNormalize: false,
          primitiveTag: 'boolean',
        };
      case 'ZodNull':
        return { check: isNull, acceptsUndefined: false, mayNormalize: false };
      case 'ZodUndefined':
      case 'ZodVoid':
        return { check: isUndefined, acceptsUndefined: true, mayNormalize: false };
      case 'ZodAny':
      case 'ZodUnknown':
        return { check: alwaysTrue, acceptsUndefined: true, mayNormalize: false };
      case 'ZodNever':
        return { check: alwaysFalse, acceptsUndefined: false, mayNormalize: false };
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
        const innerCheck = inner.check;
        return {
          check: (v) => v === undefined || innerCheck(v),
          acceptsUndefined: true,
          mayNormalize: inner.mayNormalize,
        };
      }
      case 'ZodNullable': {
        if (!def.innerType) return null;
        const inner = compileNode(def.innerType, depth + 1, seen);
        if (!inner) return null;
        const innerCheck = inner.check;
        return {
          check: (v) => v === null || innerCheck(v),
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
 * Compile (or retrieve from cache) a fast non-mutating validator predicate for
 * `schema`, or `null` if the schema is ineligible and must use `schema.safeParse`.
 */
export function getFastValidator(schema: z.ZodTypeAny): FastCheckFn | null {
  if (typeof schema !== 'object' || schema === null) return null;
  const cached = validatorCache.get(schema);
  if (cached !== undefined) return cached;

  const compiled = compileNode(schema, 0, new Set<object>());
  const fn = compiled ? compiled.check : null;
  validatorCache.set(schema, fn);
  return fn;
}

/**
 * Fast-path drop-in replacement for `schema.safeParse(value)`.
 *
 * For eligible pure-check Zod schemas, validates `value` without allocating
 * intermediate parse contexts, objects, or arrays. When the schema is ineligible
 * or the fast check returns `false` (invalid input, unknown keys to strip,
 * non-plain prototypes, sparse arrays, etc.), falls back to `schema.safeParse(value)`
 * so results and Zod error issues are 100% identical.
 */
export function fastSafeParse<T extends z.ZodTypeAny>(
  schema: T,
  value: unknown,
): z.SafeParseReturnType<z.input<T>, z.output<T>> {
  const fastCheck = getFastValidator(schema);
  if (fastCheck?.(value)) {
    return { success: true, data: value as z.output<T> };
  }
  return schema.safeParse(value);
}
