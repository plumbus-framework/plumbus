import type { z } from 'zod';
import { extractPathParamNames } from '../manifest/path-params.js';
import {
  cloneJsonSchema,
  getCachedOpenApiEntry,
  zodToOpenApiSchema,
} from './zod-to-openapi-schema.js';

type JsonSchema = Record<string, unknown>;

function makePathParamMatcher(names: readonly string[]): ((name: string) => boolean) | undefined {
  if (names.length === 0) return undefined;
  if (names.length === 1) {
    const single = names[0];
    return (name: string) => name === single;
  }
  const set = new Set(names);
  return (name: string) => set.has(name);
}

/** Build OpenAPI query parameters (one per non-path input field) for GET operations. */
export function buildGetQueryParameters(
  inputSchema: z.ZodTypeAny,
  path: string,
  pathParamNames?: readonly string[],
): Record<string, unknown>[] {
  const entry = getCachedOpenApiEntry(inputSchema);
  const properties = entry.properties;
  if (!properties) {
    return [];
  }

  const isPathParam = makePathParamMatcher(pathParamNames ?? extractPathParamNames(path));
  const required = entry.requiredSet;
  const parameters: Record<string, unknown>[] = [];

  for (const name in properties) {
    if (!Object.hasOwn(properties, name)) continue;
    if (isPathParam?.(name)) {
      continue;
    }
    const fieldSchema = properties[name];
    if (fieldSchema === undefined) continue;
    parameters.push({
      in: 'query',
      name,
      required: required?.has(name) ?? false,
      schema: cloneJsonSchema(fieldSchema),
    });
  }

  return parameters;
}

/** Build request body schema for non-GET operations, omitting path-parameter fields. */
export function buildRequestBodySchema(
  inputSchema: z.ZodTypeAny,
  path: string,
  pathParamNames?: readonly string[],
): JsonSchema {
  const entry = getCachedOpenApiEntry(inputSchema);
  const properties = entry.properties;
  if (!properties) {
    return zodToOpenApiSchema(inputSchema);
  }

  const isPathParam = makePathParamMatcher(pathParamNames ?? extractPathParamNames(path));
  const required = entry.requiredSet;

  const bodyProperties: Record<string, JsonSchema> = {};
  const bodyRequired: string[] = [];
  for (const name in properties) {
    if (!Object.hasOwn(properties, name)) continue;
    if (isPathParam?.(name)) {
      continue;
    }
    const fieldSchema = properties[name];
    if (fieldSchema === undefined) continue;
    bodyProperties[name] = cloneJsonSchema(fieldSchema);
    if (required?.has(name)) {
      bodyRequired.push(name);
    }
  }

  const schema: JsonSchema = {
    type: 'object',
    properties: bodyProperties,
  };
  if (bodyRequired.length > 0) {
    schema.required = bodyRequired;
  }
  return schema;
}

/** Build OpenAPI path parameters from `{param}` tokens in the route path. */
export function buildPathParameters(
  inputSchema: z.ZodTypeAny,
  path: string,
  pathParamNames?: readonly string[],
): Record<string, unknown>[] {
  const names = pathParamNames ?? extractPathParamNames(path);
  if (names.length === 0) {
    return [];
  }
  const properties = getCachedOpenApiEntry(inputSchema).properties;

  const params = new Array<Record<string, unknown>>(names.length);
  for (let i = 0; i < names.length; i++) {
    const name = names[i];
    if (name === undefined) continue;
    const fieldSchema = properties?.[name];
    params[i] = {
      in: 'path',
      name,
      required: true,
      schema: fieldSchema !== undefined ? cloneJsonSchema(fieldSchema) : { type: 'string' },
    };
  }
  return params;
}
