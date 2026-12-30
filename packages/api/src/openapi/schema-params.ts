import type { z } from '@plumbus/core/zod';
import { extractPathParamNames } from '../manifest/path-params.js';
import { zodToOpenApiSchema } from './zod-to-openapi-schema.js';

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

function getObjectProperties(schema: JsonSchema): Record<string, JsonSchema> | undefined {
  if (
    schema.type === 'object' &&
    typeof schema.properties === 'object' &&
    schema.properties !== null
  ) {
    return schema.properties as Record<string, JsonSchema>;
  }
  return undefined;
}

/** Build OpenAPI query parameters (one per non-path input field) for GET operations. */
export function buildGetQueryParameters(
  inputSchema: z.ZodTypeAny,
  path: string,
  pathParamNames?: readonly string[],
  convertedInput?: JsonSchema,
): Record<string, unknown>[] {
  const json = convertedInput ?? zodToOpenApiSchema(inputSchema);
  const properties = getObjectProperties(json);
  if (!properties) {
    return [];
  }

  const isPathParam = makePathParamMatcher(pathParamNames ?? extractPathParamNames(path));
  const required = Array.isArray(json.required) ? new Set(json.required as string[]) : undefined;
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
      schema: fieldSchema,
    });
  }

  return parameters;
}

/** Build request body schema for non-GET operations, omitting path-parameter fields. */
export function buildRequestBodySchema(
  inputSchema: z.ZodTypeAny,
  path: string,
  pathParamNames?: readonly string[],
  convertedInput?: JsonSchema,
): JsonSchema {
  const json = convertedInput ?? zodToOpenApiSchema(inputSchema);
  const properties = getObjectProperties(json);
  if (!properties) {
    return json;
  }

  const isPathParam = makePathParamMatcher(pathParamNames ?? extractPathParamNames(path));
  const required = Array.isArray(json.required) ? new Set(json.required as string[]) : undefined;

  const bodyProperties: Record<string, JsonSchema> = {};
  const bodyRequired: string[] = [];
  for (const name in properties) {
    if (!Object.hasOwn(properties, name)) continue;
    if (isPathParam?.(name)) {
      continue;
    }
    const fieldSchema = properties[name];
    if (fieldSchema === undefined) continue;
    bodyProperties[name] = fieldSchema;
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
  convertedInput?: JsonSchema,
): Record<string, unknown>[] {
  const names = pathParamNames ?? extractPathParamNames(path);
  if (names.length === 0) {
    return [];
  }
  const json = convertedInput ?? zodToOpenApiSchema(inputSchema);
  const properties = getObjectProperties(json);

  const params = new Array<Record<string, unknown>>(names.length);
  for (let i = 0; i < names.length; i++) {
    const name = names[i];
    if (name === undefined) continue;
    const fieldSchema =
      properties && Object.hasOwn(properties, name) ? properties[name] : undefined;
    params[i] = {
      in: 'path',
      name,
      required: true,
      schema: fieldSchema !== undefined ? fieldSchema : { type: 'string' },
    };
  }
  return params;
}
