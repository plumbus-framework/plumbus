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

/** Field names whose changes alone are not worth an audit record (`auditSilent: true`). */
export function getAuditSilentFields(entity: EntityDefinition): string[] {
  return Object.entries(entity.fields)
    .filter(([, descriptor]) => descriptor.options.auditSilent === true)
    .map(([name]) => name);
}

/** Token substituted for redacted structured log metadata. */
export const LOG_MASK_TOKEN = '***MASKED***';

/** Token substituted for redacted audit-record field values (stored-data compat). */
export const AUDIT_MASK_TOKEN = '***';

function maskValue(
  value: unknown,
  keySet: ReadonlySet<string>,
  token: string,
  ancestors: WeakSet<object>,
): unknown {
  if (value === null || typeof value !== 'object') return value;
  if (ancestors.has(value)) return '[Circular]';
  if (value instanceof Date) {
    if (Object.keys(value).length === 0 && !Object.hasOwn(value, 'toJSON')) {
      return new Date(Date.prototype.getTime.call(value));
    }
    return maskObject(value as unknown as Record<string, unknown>, keySet, token, ancestors);
  }
  if (value instanceof RegExp) {
    if (Object.keys(value).length === 0 && !Object.hasOwn(value, 'toJSON')) {
      const copy = new RegExp(value.source, value.flags);
      copy.lastIndex = value.lastIndex;
      return copy;
    }
    return maskObject(value as unknown as Record<string, unknown>, keySet, token, ancestors);
  }
  if (Array.isArray(value)) {
    return maskArray(value, keySet, token, ancestors);
  }
  return maskObject(value as Record<string, unknown>, keySet, token, ancestors);
}

function maskArray(
  arr: unknown[],
  keySet: ReadonlySet<string>,
  token: string,
  ancestors: WeakSet<object>,
): unknown[] {
  const len = arr.length;
  const copy = new Array<unknown>(len);
  ancestors.add(arr);
  try {
    for (let i = 0; i < len; i++) {
      copy[i] = maskValue(arr[i], keySet, token, ancestors);
    }
    return copy;
  } finally {
    ancestors.delete(arr);
  }
}

function maskObject(
  record: Record<string, unknown>,
  keySet: ReadonlySet<string>,
  token: string,
  ancestors: WeakSet<object>,
): Record<string, unknown> {
  const copy: Record<string, unknown> = {};
  ancestors.add(record);
  try {
    for (const key in record) {
      if (!Object.hasOwn(record, key)) continue;
      let masked: unknown;
      if (keySet.has(key)) {
        masked = token;
      } else {
        const entry = record[key];
        // Omit own `toJSON()` functions so `JSON.stringify` on the masked snapshot cannot
        // invoke a custom serializer that leaks unmasked sensitive values.
        if (key === 'toJSON' && typeof entry === 'function') {
          continue;
        }
        masked = maskValue(entry, keySet, token, ancestors);
      }
      if (key === '__proto__') {
        Object.defineProperty(copy, key, {
          value: masked,
          writable: true,
          enumerable: true,
          configurable: true,
        });
      } else {
        copy[key] = masked;
      }
    }
    return copy;
  } finally {
    ancestors.delete(record);
  }
}

/**
 * Deep-mask values whose keys appear in `maskKeys` (top-level or nested objects).
 * Returns a fresh plain-object/array snapshot (and clones plain `Date`/`RegExp`
 * instances, or masks them as plain objects if they carry own enumerable properties
 * or custom `toJSON`) so post-log mutations cannot alter retained log metadata and
 * custom `toJSON()`/getter hooks never bypass masking.
 * Safe on circular references and constructs the key lookup set once per top-level call.
 */
export function maskSensitiveValues(
  value: unknown,
  maskKeys: readonly string[] | ReadonlySet<string>,
  token: string = LOG_MASK_TOKEN,
): unknown {
  const keySet = maskKeys instanceof Set ? maskKeys : new Set(maskKeys);
  if (keySet.size === 0) return value;
  if (value === null || typeof value !== 'object') return value;
  const ancestors = new WeakSet<object>();
  return maskValue(value, keySet, token, ancestors);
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
