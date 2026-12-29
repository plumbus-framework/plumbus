import type { EntityDefinition } from '../types/entity.js';
import type { FieldClassification } from '../types/enums.js';

const SENSITIVE_CLASSIFICATIONS = new Set<FieldClassification>([
  'sensitive',
  'highly_sensitive',
  'personal',
]);

/**
 * Field names that should be masked in audit logs and structured log metadata,
 * based on `maskedInLogs` or sensitive field classifications.
 */
export function getMaskedFields(entity: EntityDefinition): string[] {
  const masked: string[] = [];

  for (const [name, descriptor] of Object.entries(entity.fields)) {
    const opts = descriptor.options;
    if (opts.maskedInLogs) {
      masked.push(name);
    } else if (opts.classification && SENSITIVE_CLASSIFICATIONS.has(opts.classification)) {
      masked.push(name);
    }
  }
  return masked;
}

/** Token substituted for redacted structured log metadata. */
export const LOG_MASK_TOKEN = '***MASKED***';

/** Token substituted for redacted audit-record field values (stored-data compat). */
export const AUDIT_MASK_TOKEN = '***';

function isTraversableObject(value: unknown): value is object {
  return (
    value !== null &&
    typeof value === 'object' &&
    !(value instanceof Date) &&
    !(value instanceof RegExp)
  );
}

function maskArray(
  arr: unknown[],
  keySet: ReadonlySet<string>,
  token: string,
  ancestors: WeakSet<object> | undefined,
): unknown[] {
  const len = arr.length;
  if (len === 0) return arr;

  let copy: unknown[] | undefined;
  let addedToAncestors = false;
  let activeAncestors = ancestors;

  try {
    for (let i = 0; i < len; i++) {
      const entry = arr[i];
      let masked: unknown;
      if (isTraversableObject(entry)) {
        if (activeAncestors === undefined) {
          activeAncestors = new WeakSet<object>();
        }
        if (!addedToAncestors) {
          activeAncestors.add(arr);
          addedToAncestors = true;
        }
        masked = maskNode(entry, keySet, token, activeAncestors);
      } else {
        masked = entry;
      }

      if (copy !== undefined) {
        copy[i] = masked;
      } else if (!Object.is(masked, entry)) {
        copy = arr.slice(0, i);
        copy.length = len;
        copy[i] = masked;
      }
    }
    return copy ?? arr;
  } finally {
    if (addedToAncestors && activeAncestors !== undefined) {
      activeAncestors.delete(arr);
    }
  }
}

function maskObject(
  record: Record<string, unknown>,
  keySet: ReadonlySet<string>,
  token: string,
  ancestors: WeakSet<object> | undefined,
): Record<string, unknown> {
  let copy: Record<string, unknown> | undefined;
  let addedToAncestors = false;
  let activeAncestors = ancestors;

  try {
    for (const key in record) {
      if (!Object.hasOwn(record, key)) continue;
      const entry = record[key];
      let masked: unknown;
      if (keySet.has(key)) {
        masked = token;
      } else if (isTraversableObject(entry)) {
        if (activeAncestors === undefined) {
          activeAncestors = new WeakSet<object>();
        }
        if (!addedToAncestors) {
          activeAncestors.add(record);
          addedToAncestors = true;
        }
        masked = maskNode(entry, keySet, token, activeAncestors);
      } else {
        masked = entry;
      }

      if (copy !== undefined) {
        copy[key] = masked;
      } else if (!Object.is(masked, entry)) {
        copy = {};
        for (const prevKey in record) {
          if (prevKey === key) break;
          if (Object.hasOwn(record, prevKey)) {
            copy[prevKey] = record[prevKey];
          }
        }
        copy[key] = masked;
      }
    }
    return copy ?? record;
  } finally {
    if (addedToAncestors && activeAncestors !== undefined) {
      activeAncestors.delete(record);
    }
  }
}

function maskNode(
  value: unknown,
  keySet: ReadonlySet<string>,
  token: string,
  ancestors: WeakSet<object>,
): unknown {
  if (!isTraversableObject(value)) return value;
  if (ancestors.has(value)) return '[Circular]';
  if (Array.isArray(value)) {
    return maskArray(value, keySet, token, ancestors);
  }
  return maskObject(value as Record<string, unknown>, keySet, token, ancestors);
}

/**
 * Deep-mask values whose keys appear in `maskKeys` (top-level or nested objects).
 * Copy-on-write: returns clean subtrees by reference without cloning; allocates only along
 * paths where a sensitive key or circular reference is replaced.
 * Safe on circular references and constructs the key lookup set once per top-level call.
 */
export function maskSensitiveValues(
  value: unknown,
  maskKeys: readonly string[] | ReadonlySet<string>,
  token: string = LOG_MASK_TOKEN,
): unknown {
  const keySet = maskKeys instanceof Set ? maskKeys : new Set(maskKeys);
  if (keySet.size === 0) return value;
  if (!isTraversableObject(value)) return value;
  if (Array.isArray(value)) {
    return maskArray(value, keySet, token, undefined);
  }
  return maskObject(value as Record<string, unknown>, keySet, token, undefined);
}

/** Collect unique masked field names across all registered entities. */
export function collectMaskedFieldsFromEntities(entities: EntityDefinition[]): string[] {
  const names = new Set<string>();
  for (const entity of entities) {
    for (const field of getMaskedFields(entity)) {
      names.add(field);
    }
  }
  return Array.from(names);
}
