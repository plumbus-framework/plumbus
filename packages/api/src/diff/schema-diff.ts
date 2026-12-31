import type { DiffEntry } from '../openapi/types.js';

interface JsonSchema {
  type?: string;
  format?: string;
  enum?: unknown[];
  properties?: Record<string, JsonSchema>;
  required?: string[];
  items?: JsonSchema;
  allOf?: JsonSchema[];
}

function extractRequestSchema(op: Record<string, unknown>): JsonSchema | undefined {
  const requestBody = op.requestBody as
    | { content?: { 'application/json'?: { schema?: JsonSchema } } }
    | undefined;
  if (requestBody) {
    return requestBody.content?.['application/json']?.schema;
  }

  // A GET without query fields may omit parameters or have only path parameters.
  // Keep the empty object so adding the first required query field is compared.
  const parameters = op.parameters as
    | { in?: string; name?: string; required?: boolean; schema?: JsonSchema }[]
    | undefined;
  const properties: Record<string, JsonSchema> = Object.create(null);
  const required: string[] = [];
  for (const param of parameters ?? []) {
    if (param.in !== 'query' || !param.name) {
      continue;
    }
    properties[param.name] = param.schema ?? { type: 'string' };
    if (param.required) {
      required.push(param.name);
    }
  }
  return { type: 'object', properties, required };
}

function extractResponseDataSchema(op: Record<string, unknown>): JsonSchema | undefined {
  const responses = op.responses as
    | Record<string, { content?: { 'application/json'?: { schema?: JsonSchema } } }>
    | undefined;
  const schema = responses?.['200']?.content?.['application/json']?.schema;
  // Generated operations use allOf with an envelope reference and an inline data schema.
  // Unwrap only the envelope, even when the payload has its own field named data.
  const envelope = schema?.allOf?.find((part) => part.properties?.data) ?? schema;
  return envelope?.properties?.data ?? envelope;
}

// Preserve comparison of an inline object wrapped in allOf alongside a reference.
function inlineSchema(schema: JsonSchema): JsonSchema {
  if (schema.properties) return schema;
  return schema.allOf?.find((part) => part.properties) ?? schema;
}

function schemaTypeKey(schema: JsonSchema): string {
  if (schema.enum) {
    return `enum:${JSON.stringify(schema.enum)}`;
  }
  const type = schema.type ?? 'unknown';
  const format = schema.format ? `:${schema.format}` : '';
  return `${String(type)}${format}`;
}

function sameEnumValues(prevEnum: unknown[], nextEnum: unknown[]): boolean {
  if (prevEnum === nextEnum) {
    return true;
  }
  if (prevEnum.length !== nextEnum.length) {
    return false;
  }
  for (let i = 0; i < prevEnum.length; i++) {
    const a = prevEnum[i];
    const b = nextEnum[i];
    if (a === b) {
      continue;
    }
    if (
      (typeof a === 'string' && typeof b === 'string') ||
      (typeof a === 'boolean' && typeof b === 'boolean') ||
      (typeof a === 'number' && typeof b === 'number' && Number.isFinite(a) && Number.isFinite(b))
    ) {
      return false;
    }
    return JSON.stringify(prevEnum) === JSON.stringify(nextEnum);
  }
  return true;
}

function sameSchemaType(prevField: JsonSchema, nextField: JsonSchema): boolean {
  if (Array.isArray(prevField.enum) && Array.isArray(nextField.enum)) {
    return sameEnumValues(prevField.enum, nextField.enum);
  }
  return schemaTypeKey(prevField) === schemaTypeKey(nextField);
}

interface SchemaComparison {
  operationId: string;
  direction: 'request' | 'response';
  breaking: DiffEntry[];
  nonBreaking: DiffEntry[];
}

function compareSchemas(
  previousSchema: JsonSchema,
  currentSchema: JsonSchema,
  ctx: SchemaComparison,
  path = '',
): void {
  const { operationId, direction, breaking, nonBreaking } = ctx;
  const prev = inlineSchema(previousSchema);
  const next = inlineSchema(currentSchema);
  const location = path || (direction === 'request' ? 'body' : 'data');
  if (!sameSchemaType(prev, next)) {
    breaking.push({
      kind: direction === 'response' ? 'changed-response-type' : 'changed-request-type',
      message: `${direction} field "${location}" type changed in ${operationId}`,
      operationId,
    });
  }

  const prevEnum = Array.isArray(prev.enum) ? prev.enum : undefined;
  const nextEnum = Array.isArray(next.enum) ? next.enum : undefined;
  if (prevEnum && nextEnum && prevEnum !== nextEnum) {
    const nextEnumSet = new Set(nextEnum);
    const removed = prevEnum.filter((v) => !nextEnumSet.has(v));
    if (removed.length > 0) {
      breaking.push({
        kind: 'enum-value-removed',
        message: `Enum values removed from "${location}" in ${operationId}: ${removed.join(', ')}`,
        operationId,
      });
    }
  }

  if (prev.type === 'array' && next.type === 'array' && prev.items && next.items) {
    compareSchemas(prev.items, next.items, ctx, `${path}[]`);
  }
  if (!prev.properties || !next.properties) return;

  const fieldPath = (name: string) => (path ? `${path}.${name}` : name);
  const prevRequired = new Set(Array.isArray(prev.required) ? prev.required : []);
  const nextRequired = new Set(Array.isArray(next.required) ? next.required : []);

  for (const [name, prevField] of Object.entries(prev.properties)) {
    const nextField = next.properties[name];
    if (!nextField || !Object.hasOwn(next.properties, name)) {
      const kind = direction === 'response' ? 'removed-response-field' : 'removed-request-field';
      const severity = direction === 'response' ? 'breaking' : 'non-breaking';
      const entry: DiffEntry = {
        kind,
        message: `${direction} field "${fieldPath(name)}" removed from ${operationId}`,
        operationId,
      };
      if (severity === 'breaking') {
        breaking.push(entry);
      } else {
        nonBreaking.push(entry);
      }
      continue;
    }

    compareSchemas(prevField, nextField, ctx, fieldPath(name));
  }

  for (const name of Object.keys(next.properties)) {
    if (Object.hasOwn(prev.properties, name)) {
      continue;
    }
    const isRequired = nextRequired.has(name);
    const kind =
      direction === 'response'
        ? isRequired
          ? 'added-required-response-field'
          : 'added-optional-response-field'
        : isRequired
          ? 'added-required-input'
          : 'added-optional-input';
    const entry: DiffEntry = {
      kind,
      message: `${direction} field "${fieldPath(name)}" added to ${operationId}${isRequired ? ' (required)' : ''}`,
      operationId,
    };
    if (direction === 'request' && isRequired) {
      breaking.push(entry);
    } else {
      nonBreaking.push(entry);
    }
  }

  for (const name of nextRequired) {
    if (!prevRequired.has(name) && Object.hasOwn(prev.properties, name)) {
      const entry: DiffEntry = {
        kind:
          direction === 'response'
            ? 'response-field-became-required'
            : 'request-field-became-required',
        message: `${direction} field "${fieldPath(name)}" became required in ${operationId}`,
        operationId,
      };
      if (direction === 'request') {
        breaking.push(entry);
      } else {
        nonBreaking.push(entry);
      }
    }
  }
}

function extractRequiredScopes(op: Record<string, unknown>): string[] {
  const scopes = new Set<string>();
  const security = op.security as Record<string, string[]>[] | undefined;
  if (security) {
    for (const requirement of security) {
      for (const schemeScopes of Object.values(requirement)) {
        for (const scope of schemeScopes) {
          scopes.add(scope);
        }
      }
    }
  }
  const extension = op['x-plumbus-required-scopes'] as string[] | undefined;
  if (extension) {
    for (const scope of extension) {
      scopes.add(scope);
    }
  }
  return [...scopes];
}

function errorResponseShape(op: Record<string, unknown>): string {
  const codes = ['400', '401', '403', '404', '409', '500'];
  const responses = op.responses as Record<string, { description?: string }> | undefined;
  return codes.map((c) => (responses?.[c] ? '1' : '0')).join('');
}

export function diffOperationSchemas(
  operationId: string,
  prevOp: Record<string, unknown>,
  nextOp: Record<string, unknown>,
): { breaking: DiffEntry[]; nonBreaking: DiffEntry[] } {
  const breaking: DiffEntry[] = [];
  const nonBreaking: DiffEntry[] = [];

  const prevRequest = extractRequestSchema(prevOp);
  const nextRequest = extractRequestSchema(nextOp);
  if (prevRequest && nextRequest) {
    compareSchemas(prevRequest, nextRequest, {
      operationId,
      direction: 'request',
      breaking,
      nonBreaking,
    });
  }

  const prevResponse = extractResponseDataSchema(prevOp);
  const nextResponse = extractResponseDataSchema(nextOp);
  if (prevResponse && nextResponse) {
    compareSchemas(prevResponse, nextResponse, {
      operationId,
      direction: 'response',
      breaking,
      nonBreaking,
    });
  }

  const prevScopes = extractRequiredScopes(prevOp);
  const nextScopes = extractRequiredScopes(nextOp);
  for (const scope of nextScopes) {
    if (!prevScopes.includes(scope)) {
      breaking.push({
        kind: 'tightened-scopes',
        message: `Scope "${scope}" added to ${operationId}`,
        operationId,
      });
    }
  }

  if (errorResponseShape(prevOp) !== errorResponseShape(nextOp)) {
    breaking.push({
      kind: 'changed-error-shape',
      message: `Error response shape changed for ${operationId}`,
      operationId,
    });
  }

  return { breaking, nonBreaking };
}
