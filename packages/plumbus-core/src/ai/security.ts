// ── AI Security Boundaries ──
// Detect classified fields in prompt inputs, warn or redact sensitive data

import type { EntityDefinition } from '../types/entity.js';
import type { FieldClassification } from '../types/enums.js';

// ── Security Check Result ──
export interface SecurityCheckResult {
  safe: boolean;
  warnings: SecurityWarning[];
  redactedInput?: Record<string, unknown>;
  /** True when mode is "block" and classified fields were detected */
  blocked?: boolean;
}

export interface SecurityWarning {
  field: string;
  classification: FieldClassification;
  entity?: string;
  message: string;
}

// ── Classification thresholds ──
const CLASSIFICATION_LEVEL: Record<FieldClassification, number> = {
  public: 0,
  internal: 1,
  personal: 2,
  sensitive: 3,
  highly_sensitive: 4,
};

export type AISecurityMode = 'block' | 'redact';

export interface AISecurityConfig {
  /** Block the AI call or redact classified fields before sending (default: "redact") */
  mode?: AISecurityMode;
  /** Minimum classification level that triggers a warning (default: "sensitive") */
  warnThreshold?: FieldClassification;
  /** Minimum classification level that triggers automatic redaction (default: "highly_sensitive") */
  redactThreshold?: FieldClassification;
  /** Registered entity definitions to cross-reference field names */
  entities?: EntityDefinition[];
}

/**
 * Merge config overrides with entity registry definitions for runtime AI security.
 */
export function buildAISecurityConfig(
  entities: EntityDefinition[],
  overrides?: AISecurityConfig,
): AISecurityConfig | undefined {
  if (!overrides) {
    return undefined;
  }

  return {
    mode: overrides.mode ?? 'redact',
    warnThreshold: overrides.warnThreshold ?? 'sensitive',
    redactThreshold: overrides.redactThreshold ?? 'highly_sensitive',
    entities: overrides.entities ?? entities,
  };
}

function classificationLevel(c: FieldClassification): number {
  return CLASSIFICATION_LEVEL[c] ?? -1;
}

type FieldClassificationEntry = {
  classification: FieldClassification;
  level: number;
  entity: string;
};

type FieldClassificationMap = Map<string, FieldClassificationEntry>;

interface CachedFieldClassification {
  snapshot: EntityDefinition[];
  map: FieldClassificationMap;
}

const fieldClassificationCache = new WeakMap<EntityDefinition[], CachedFieldClassification>();

/**
 * Build a map of field name → highest classification from entity definitions.
 * Verifies element identity so in-place array mutations never serve stale rules.
 */
function buildFieldClassificationMap(entities: EntityDefinition[]): FieldClassificationMap {
  const cached = fieldClassificationCache.get(entities);
  if (
    cached &&
    cached.snapshot.length === entities.length &&
    cached.snapshot.every((entity, index) => entity === entities[index])
  ) {
    return cached.map;
  }
  const map: FieldClassificationMap = new Map();
  for (const entity of entities) {
    for (const [fieldName, descriptor] of Object.entries(entity.fields)) {
      const cls = descriptor.options?.classification;
      if (!cls) continue;
      const level = classificationLevel(cls);
      const existing = map.get(fieldName);
      if (!existing || level > existing.level) {
        map.set(fieldName, { classification: cls, level, entity: entity.name });
      }
    }
  }
  fieldClassificationCache.set(entities, { snapshot: [...entities], map });
  return map;
}

/**
 * Check prompt input values against known field classifications.
 * Recursively scans nested objects for sensitive fields.
 * Returns warnings for sensitive data and optionally redacts via single-pass
 * copy-on-write cloning (leaving caller input immutable and untouched subtrees shared).
 */
export function checkPromptSecurity(
  input: Record<string, unknown>,
  config?: AISecurityConfig,
): SecurityCheckResult {
  const entities = config?.entities;
  if (!entities || entities.length === 0) {
    return { safe: true, warnings: [], redactedInput: undefined, blocked: false };
  }

  const fieldMap = buildFieldClassificationMap(entities);
  if (fieldMap.size === 0) {
    return { safe: true, warnings: [], redactedInput: undefined, blocked: false };
  }

  const warnLevel = classificationLevel(config?.warnThreshold ?? 'sensitive');
  const redactLevel = classificationLevel(config?.redactThreshold ?? 'highly_sensitive');
  const mode = config?.mode ?? 'redact';
  const warnings: SecurityWarning[] = [];

  function processArray(arr: unknown[], path: string): unknown[] {
    let cloned: unknown[] | null = null;
    for (let i = 0; i < arr.length; i++) {
      const item = arr[i];
      if (item !== null && typeof item === 'object') {
        const itemPath = `${path}[${i}]`;
        const next = Array.isArray(item)
          ? processArray(item, itemPath)
          : processObject(item as Record<string, unknown>, itemPath);
        if (next !== item) {
          if (!cloned) cloned = arr.slice();
          cloned[i] = next;
        }
      }
    }
    return cloned ?? arr;
  }

  function cloneForRedaction(obj: Record<string, unknown>): Record<string, unknown> {
    const copy = { ...obj };
    // Drop any own function-valued `toJSON` (method, arrow, bound, or closure) so
    // JSON serialization and explainability use the redacted fields rather than
    // invoking a function that may close over the unredacted original object.
    if (typeof copy.toJSON === 'function') {
      delete copy.toJSON;
    }
    return copy;
  }

  function processObject(obj: Record<string, unknown>, path: string): Record<string, unknown> {
    let cloned: Record<string, unknown> | null = null;
    for (const key in obj) {
      if (!Object.hasOwn(obj, key)) continue;
      const fieldInfo = fieldMap.get(key);

      if (fieldInfo) {
        if (fieldInfo.level >= warnLevel) {
          const fullPath = path ? `${path}.${key}` : key;
          warnings.push({
            field: fullPath,
            classification: fieldInfo.classification,
            entity: fieldInfo.entity,
            message: `Field "${fullPath}" has classification "${fieldInfo.classification}" (from entity "${fieldInfo.entity}") — included in AI prompt input`,
          });
        }

        if (fieldInfo.level >= redactLevel) {
          if (mode !== 'block' || warnings.length === 0) {
            if (!cloned) cloned = cloneForRedaction(obj);
            cloned[key] = '[REDACTED]';
          }
          continue;
        }
      }

      const value = obj[key];
      if (value !== null && typeof value === 'object') {
        const fullPath = path ? `${path}.${key}` : key;
        const next = Array.isArray(value)
          ? processArray(value, fullPath)
          : processObject(value as Record<string, unknown>, fullPath);
        if (next !== value) {
          if (!cloned) cloned = cloneForRedaction(obj);
          cloned[key] = next;
        }
      }
    }
    return cloned ?? obj;
  }

  const processed = processObject(input, '');
  const blocked = mode === 'block' && warnings.length > 0;
  const redactedInput = !blocked && processed !== input ? processed : undefined;

  return {
    safe: warnings.length === 0,
    warnings,
    redactedInput,
    blocked,
  };
}
