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
const CLASSIFICATION_ORDER: FieldClassification[] = [
  'public',
  'internal',
  'personal',
  'sensitive',
  'highly_sensitive',
];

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
  return CLASSIFICATION_ORDER.indexOf(c);
}

type FieldClassificationMap = Map<string, { classification: FieldClassification; entity: string }>;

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
      const existing = map.get(fieldName);
      if (!existing || classificationLevel(cls) > classificationLevel(existing.classification)) {
        map.set(fieldName, { classification: cls, entity: entity.name });
      }
    }
  }
  fieldClassificationCache.set(entities, { snapshot: [...entities], map });
  return map;
}

/**
 * Check prompt input values against known field classifications.
 * Recursively scans nested objects for sensitive fields.
 * Returns warnings for sensitive data and optionally redacts.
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
  let needsRedaction = false;

  // First pass: scan without cloning so clean inputs incur zero allocation.
  function scanArray(arr: unknown[], path: string): void {
    for (let i = 0; i < arr.length; i++) {
      const item = arr[i];
      const itemPath = `${path}[${i}]`;
      if (item !== null && typeof item === 'object') {
        if (Array.isArray(item)) {
          scanArray(item, itemPath);
        } else {
          scanObject(item as Record<string, unknown>, itemPath);
        }
      }
    }
  }

  function scanObject(obj: Record<string, unknown>, path: string): void {
    for (const key of Object.keys(obj)) {
      const fieldInfo = fieldMap.get(key);
      const fullPath = path ? `${path}.${key}` : key;

      if (fieldInfo) {
        const level = classificationLevel(fieldInfo.classification);

        if (level >= warnLevel) {
          warnings.push({
            field: fullPath,
            classification: fieldInfo.classification,
            entity: fieldInfo.entity,
            message: `Field "${fullPath}" has classification "${fieldInfo.classification}" (from entity "${fieldInfo.entity}") — included in AI prompt input`,
          });
        }

        if (level >= redactLevel) {
          needsRedaction = true;
          continue;
        }
      }

      const value = obj[key];
      if (value !== null && typeof value === 'object') {
        if (Array.isArray(value)) {
          scanArray(value, fullPath);
        } else {
          scanObject(value as Record<string, unknown>, fullPath);
        }
      }
    }
  }

  scanObject(input, '');

  const blocked = mode === 'block' && warnings.length > 0;
  let redactedInput: Record<string, unknown> | undefined;

  if (!blocked && needsRedaction) {
    redactedInput = structuredClone(input);
    const redactArray = (arr: unknown[]): void => {
      for (const item of arr) {
        if (item !== null && typeof item === 'object') {
          if (Array.isArray(item)) redactArray(item);
          else redactObject(item as Record<string, unknown>);
        }
      }
    };
    const redactObject = (obj: Record<string, unknown>): void => {
      for (const key of Object.keys(obj)) {
        const fieldInfo = fieldMap.get(key);
        if (fieldInfo && classificationLevel(fieldInfo.classification) >= redactLevel) {
          obj[key] = '[REDACTED]';
          continue;
        }
        const value = obj[key];
        if (value !== null && typeof value === 'object') {
          if (Array.isArray(value)) redactArray(value);
          else redactObject(value as Record<string, unknown>);
        }
      }
    };
    redactObject(redactedInput);
  }

  return {
    safe: warnings.length === 0,
    warnings,
    redactedInput,
    blocked,
  };
}
