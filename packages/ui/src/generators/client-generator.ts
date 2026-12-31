// ── Typed API Client Generator ──
// Generates typed fetch-based API clients, React hooks, and flow trigger functions
// from capability contracts and flow definitions.

import type { CapabilityContract } from '@plumbus/core';
import { z } from 'zod';

// ── Generated Client Types ──

export type ClientAuthTransport = 'session' | 'bearer';

export interface ClientGeneratorConfig {
  /** Base URL for API requests (default: "") */
  baseUrl?: string;
  /** Include JSDoc comments in generated code */
  includeJsDoc?: boolean;
  /** Toast library import path (default: "sonner") */
  toastImport?: string;
  /** Auth transport for generated fetch clients */
  authTransport?: ClientAuthTransport;
  /**
   * Import path for the auth helper module (default: "./auth", suited to bundler
   * resolution). Targets using node16/nodenext resolution must pass "./auth.js".
   */
  authModuleImport?: string;
  /**
   * Share concurrent identical GET calls: while one is in flight, the same call (same
   * URL and headers, no AbortSignal) awaits it and gets its own copy of the result.
   * Default off.
   */
  dedupeQueries?: boolean;
  /**
   * Optional short-lived client-side TTL cache for GET query responses, in milliseconds.
   * When > 0, successful GET responses (without an AbortSignal) share in-flight requests
   * and are cached for up to `queryCacheTtlMs` ms (bounded to 256 entries, cloned on
   * read/store for mutation safety, cleared on auth changes, mutations, flow starts
   * and explicit `clearQueryCache()` calls). Default: 0 (disabled).
   */
  queryCacheTtlMs?: number;
  /**
   * Suffix for relative imports between split modules (`generateSplitClientFiles`,
   * `generateSplitHooksFiles`): "" (default, bundler resolution) or ".js" (node16/nodenext).
   */
  importExtension?: '' | '.js';
}

// ── Helpers ──

function toKebabCase(str: string): string {
  return str
    .replace(/([a-z])([A-Z])/g, '$1-$2')
    .replace(/[\s_]+/g, '-')
    .toLowerCase();
}

function toPascalCase(str: string): string {
  return str.replace(/(^|[-_ ])(\w)/g, (_, _sep: string, c: string) => c.toUpperCase());
}

function toCamelCase(str: string): string {
  const pc = toPascalCase(str);
  return pc.charAt(0).toLowerCase() + pc.slice(1);
}

/** Client export name for a capability (matches `generateTypedClient`). */
export function capabilityClientFnName(cap: Pick<CapabilityContract, 'name'>): string {
  return toCamelCase(cap.name);
}

/** Client export name for a flow trigger (matches `generateFlowTrigger`). */
export function flowTriggerFnName(flow: FlowTriggerInput): string {
  return `start${toPascalCase(flow.name)}`;
}

function httpMethod(kind: string): string {
  return kind === 'query' ? 'GET' : 'POST';
}

function capabilityPath(domain: string, name: string): string {
  return `/api/${domain}/${toKebabCase(name)}`;
}

// The specifier is emitted verbatim because the correct form depends on the consuming
// target. The default suits the Next.js template (`moduleResolution: "bundler"`), where a
// `.js` suffix is unresolvable — Turbopack has no `extensionAlias`, so `./auth.js` never
// matches `auth.ts` (vercel/next.js#82945). Targets compiled with node16/nodenext (the
// browser-extension scaffold) must pass an explicit `./auth.js`.
function authImportPath(config?: ClientGeneratorConfig): string {
  return config?.authModuleImport ?? './auth';
}

/** Capability marker read by `plumbus ui generate --query-cache-ttl` to verify `@plumbus/ui` supports TTL query caching. */
export const supportsQueryCacheTtl = true;

const QueryCacheTtlMs = z.number().int().safe().min(0).catch(0);

function resolveQueryCacheTtlMs(config?: ClientGeneratorConfig): number {
  return QueryCacheTtlMs.parse(config?.queryCacheTtlMs ?? 0);
}

function hasSharedQueries(config?: ClientGeneratorConfig): boolean {
  return Boolean(config?.dedupeQueries) || resolveQueryCacheTtlMs(config) > 0;
}

// Only with the opt-in TTL cache: the name could be that of an application's own capability.
function exportsClearQueryCache(config?: ClientGeneratorConfig): boolean {
  return resolveQueryCacheTtlMs(config) > 0;
}

const sharedQueryHelper = (exp: string, identity: string, cacheTtlMs = 0) => {
  if (cacheTtlMs <= 0) {
    return `const inFlightQueries = new Map<string, Promise<unknown>>();

// Concurrent identical GET calls share one request; each caller gets its own copy.
${exp}function sharedQuery<T>(url: string, headers: Record<string, string> | undefined, run: () => Promise<T>): Promise<T> {
  // A server module can outlive the request and serve multiple users.
  if (typeof window === "undefined") return run();
  const key = JSON.stringify([url, headers, ${identity}]);
  const running = inFlightQueries.get(key) as Promise<T> | undefined;
  if (running) return running.then((value) => structuredClone(value));
  const request = run().finally(() => {
    if (inFlightQueries.get(key) === request) inFlightQueries.delete(key);
  });
  inFlightQueries.set(key, request);
  return request;
}

// A change (POST) may make running GETs stale: later GETs go to the server.
${exp}function forgetSharedQueries(): void {
  inFlightQueries.clear();
}`;
  }

  return `const QUERY_CACHE_TTL_MS = ${cacheTtlMs};
const QUERY_CACHE_MAX_ENTRIES = 256;
const inFlightQueries = new Map<string, Promise<unknown>>();
const queryCache = new Map<string, { value: unknown; expiresAt: number }>();
let queryCacheEpoch = 0;

// Concurrent identical GET calls share one request; successful results are cached for
// QUERY_CACHE_TTL_MS ms (bounded LRU). Each caller gets its own cloned copy.
${exp}function sharedQuery<T>(url: string, headers: Record<string, string> | undefined, run: () => Promise<T>): Promise<T> {
  // A server module can outlive the request and serve multiple users.
  if (typeof window === "undefined") return run();
  const key = JSON.stringify([url, headers, ${identity}]);
  const cached = queryCache.get(key);
  if (cached !== undefined) {
    if (cached.expiresAt > Date.now()) {
      queryCache.delete(key);
      queryCache.set(key, cached);
      return Promise.resolve(structuredClone(cached.value) as T);
    }
    queryCache.delete(key);
  }
  const running = inFlightQueries.get(key) as Promise<T> | undefined;
  if (running) return running.then((value) => structuredClone(value));
  const epoch = queryCacheEpoch;
  const request = run()
    .then((value) => {
      if (epoch === queryCacheEpoch) {
        if (queryCache.has(key)) queryCache.delete(key);
        while (queryCache.size >= QUERY_CACHE_MAX_ENTRIES) {
          const oldest = queryCache.keys().next().value;
          if (oldest === undefined) break;
          queryCache.delete(oldest);
        }
        queryCache.set(key, {
          value: structuredClone(value),
          expiresAt: Date.now() + QUERY_CACHE_TTL_MS,
        });
      }
      return value;
    })
    .finally(() => {
      if (inFlightQueries.get(key) === request) inFlightQueries.delete(key);
    });
  inFlightQueries.set(key, request);
  return request;
}

// A change (any POST) may make running or cached GET answers stale: later GETs go to the server.
${exp}function forgetSharedQueries(): void {
  queryCacheEpoch++;
  inFlightQueries.clear();
  queryCache.clear();
}`;
};

// A client without GET endpoints has no query state to invalidate.
function clientConfigFor(capabilities: CapabilityContract[], config?: ClientGeneratorConfig) {
  return capabilities.some((cap) => cap.kind === 'query')
    ? config
    : { ...config, dedupeQueries: false, queryCacheTtlMs: 0 };
}

function generateClientFetchHelpers(
  config?: ClientGeneratorConfig,
  authImport = authImportPath(config),
  exportHelpers = false,
): string {
  const transport = config?.authTransport ?? 'bearer';
  const exp = exportHelpers ? 'export ' : '';
  const share = hasSharedQueries(config);
  // An application's own auth module may not have these exports, which came later. The leading
  // underscore keeps the names apart from those of capabilities in the same file.
  const authExtras = share
    ? `import * as _authModule from "${authImport}";

const _auth = _authModule as unknown as {
  getStoredToken?: () => string | null;
  registerQueryCacheInvalidator?: (clear: () => void) => unknown;
};
`
    : '';
  const identity =
    transport === 'session'
      ? '_auth.getStoredToken?.()'
      : '_auth.getStoredToken ? _auth.getStoredToken() : getAuthHeaders()';
  const shared = share
    ? `\n\n${sharedQueryHelper(exp, identity, resolveQueryCacheTtlMs(config))}

_auth.registerQueryCacheInvalidator?.(forgetSharedQueries);${
        exportsClearQueryCache(config) ? '\nexport { forgetSharedQueries as clearQueryCache };' : ''
      }`
    : '';
  if (transport === 'session') {
    return `import { csrfHeaders } from "${authImport}";
${authExtras}
${exp}function clientFetchInit(
  method: string,
  headers?: Record<string, string>,
): { credentials: RequestCredentials; headers: Record<string, string> } {
  const upperMethod = method.toUpperCase();
  const hasBody = upperMethod !== "GET" && upperMethod !== "HEAD";
  return {
    credentials: "include",
    headers: {
      ...(hasBody ? { "Content-Type": "application/json" } : {}),
      ...csrfHeaders(upperMethod),
      ...headers,
    },
  };
}${shared}`;
  }

  return `import { getAuthHeaders } from "${authImport}";
${authExtras}
${exp}function clientFetchInit(
  method: string,
  headers?: Record<string, string>,
): { headers: Record<string, string> } {
  const upperMethod = method.toUpperCase();
  const hasBody = upperMethod !== "GET" && upperMethod !== "HEAD";
  return {
    headers: {
      ...(hasBody ? { "Content-Type": "application/json" } : {}),
      ...getAuthHeaders(),
      ...headers,
    },
  };
}${shared}`;
}

// ── Zod Schema → TypeScript Type String ──

function getZodTypeName(schema: unknown): string {
  if (schema && typeof schema === 'object' && '_def' in schema) {
    const def = (schema as Record<string, unknown>)._def as Record<string, unknown>;
    if (typeof def.typeName === 'string') return def.typeName;
  }
  return 'ZodUnknown';
}

function getZodDef(schema: unknown): Record<string, unknown> | null {
  if (schema && typeof schema === 'object' && '_def' in schema) {
    return (schema as Record<string, unknown>)._def as Record<string, unknown>;
  }
  return null;
}

function zodSchemaToTypeString(
  schema: unknown,
  indent = '',
  mode: 'input' | 'output' = 'input',
): string {
  const def = getZodDef(schema);
  if (!def) return 'unknown';

  const typeName = typeof def.typeName === 'string' ? def.typeName : 'ZodUnknown';

  switch (typeName) {
    case 'ZodString':
      return 'string';
    case 'ZodNumber':
    case 'ZodBigInt':
      return 'number';
    case 'ZodBoolean':
      return 'boolean';
    case 'ZodDate':
      return 'string';
    case 'ZodLiteral':
      return typeof def.value === 'string' ? `"${def.value}"` : String(def.value);
    case 'ZodEnum':
      if (Array.isArray(def.values)) {
        return (def.values as string[]).map((v) => `"${v}"`).join(' | ');
      }
      return 'string';
    case 'ZodNativeEnum':
      return 'string';
    case 'ZodArray': {
      const inner = zodSchemaToTypeString(def.type, indent, mode);
      return inner.includes('|') || inner.includes('{') ? `Array<${inner}>` : `${inner}[]`;
    }
    case 'ZodObject': {
      if (typeof def.shape === 'function') {
        const shape = (def.shape as () => Record<string, unknown>)();
        const entries = Object.entries(shape);
        if (entries.length === 0) return 'Record<string, unknown>';
        const innerIndent = `${indent}  `;
        const fields = entries.map(([key, fieldSchema]) => {
          const optional = isFieldOptional(fieldSchema);
          const innerType = zodSchemaToTypeString(unwrapWrappers(fieldSchema), innerIndent, mode);
          const nullable = getZodTypeName(fieldSchema) === 'ZodNullable';
          const typeStr = nullable ? `${innerType} | null` : innerType;
          return `${innerIndent}${key}${optional ? '?' : ''}: ${typeStr};`;
        });
        return `{\n${fields.join('\n')}\n${indent}}`;
      }
      return 'Record<string, unknown>';
    }
    case 'ZodRecord': {
      const valueType = def.valueType
        ? zodSchemaToTypeString(def.valueType, indent, mode)
        : 'unknown';
      return `Record<string, ${valueType}>`;
    }
    case 'ZodOptional':
      return zodSchemaToTypeString(def.innerType, indent, mode);
    case 'ZodNullable': {
      const inner = zodSchemaToTypeString(def.innerType, indent, mode);
      return `${inner} | null`;
    }
    case 'ZodDefault':
      return zodSchemaToTypeString(def.innerType, indent, mode);
    case 'ZodEffects': {
      // Resolve effects by input/output position. Refinements (.refine/.superRefine)
      // leave the type unchanged, so the source schema is correct in either position.
      // A transform's output is its function's return value (which Zod does not expose
      // statically) → emit `unknown` for output, source schema for input. z.preprocess
      // accepts `unknown` as input → emit `unknown` for input, inner schema for output.
      const effect = def.effect as { type?: string } | undefined;
      if (effect?.type === 'transform') {
        return mode === 'output' ? 'unknown' : zodSchemaToTypeString(def.schema, indent, mode);
      }
      if (effect?.type === 'preprocess') {
        return mode === 'input' ? 'unknown' : zodSchemaToTypeString(def.schema, indent, mode);
      }
      return zodSchemaToTypeString(def.schema, indent, mode);
    }
    case 'ZodUnion': {
      if (Array.isArray(def.options)) {
        return (def.options as unknown[])
          .map((o) => zodSchemaToTypeString(o, indent, mode))
          .join(' | ');
      }
      return 'unknown';
    }
    case 'ZodAny':
      return 'unknown';
    default:
      return 'unknown';
  }
}

function isFieldOptional(schema: unknown): boolean {
  const def = getZodDef(schema);
  if (!def) return false;
  const tn = typeof def.typeName === 'string' ? def.typeName : '';
  if (tn === 'ZodOptional' || tn === 'ZodDefault') return true;
  if (tn === 'ZodNullable' && def.innerType) return isFieldOptional(def.innerType);
  // See through .refine/.superRefine/.transform wrappers to the source schema so a
  // field like `z.string().optional().superRefine(...)` is still emitted optional.
  if (tn === 'ZodEffects' && def.schema) return isFieldOptional(def.schema);
  return false;
}

function unwrapWrappers(schema: unknown): unknown {
  const def = getZodDef(schema);
  if (!def) return schema;
  const tn = typeof def.typeName === 'string' ? def.typeName : '';
  if (tn === 'ZodOptional' || tn === 'ZodDefault' || tn === 'ZodNullable') {
    return unwrapWrappers(def.innerType);
  }
  return schema;
}

// ── Type Generators ──

/** Generate TypeScript types from a capability's Zod input/output schemas */
export function generateCapabilityTypes(cap: CapabilityContract): string {
  const pascal = toPascalCase(cap.name);
  const inputType = zodSchemaToTypeString(cap.input, '', 'input');
  const outputType = zodSchemaToTypeString(cap.output, '', 'output');
  return `export type ${pascal}Input = ${inputType};
export type ${pascal}Output = ${outputType};`;
}

// ── Client Function Generator ──

// Node's fetch types return unknown for response.json(), including failed requests.
const readErrorBody = `type ErrorBody = { message?: string; code?: string; metadata?: Record<string, unknown> };
    const body = (await response.json().catch(() => ({}))) as ErrorBody & { error?: ErrorBody };
    const err = body.error ?? body;`;

// A job can run inline (200) or be queued (202). Its Output alias describes the handler only.
function clientResultType(cap: CapabilityContract): string {
  const output = `${toPascalCase(cap.name)}Output`;
  return cap.kind === 'job' ? `${output} | { jobId: string; status: "accepted" }` : output;
}

// A GET can start before a POST or while it is running. Invalidate both groups,
// including when the POST fails or its response body cannot be read.
function mutationRequest(request: string, config?: ClientGeneratorConfig): string {
  if (!hasSharedQueries(config)) return request;
  return `forgetSharedQueries();
  try {
    ${request.replace(/\n/g, '\n  ')}
  } finally {
    forgetSharedQueries();
  }`;
}

/** Generate a typed fetch-based API client function */
export function generateTypedClient(
  cap: CapabilityContract,
  config?: ClientGeneratorConfig,
): string {
  const fnName = toCamelCase(cap.name);
  const pascal = toPascalCase(cap.name);
  const method = httpMethod(cap.kind);
  const resultType = clientResultType(cap);
  const urlPath = capabilityPath(cap.domain, cap.name);
  const base = config?.baseUrl ?? '';

  const jsdoc = config?.includeJsDoc
    ? `/** ${cap.description ?? `${cap.kind} — ${cap.name}`} */\n`
    : '';

  const queryParams =
    method === 'GET'
      ? `\n  const params = new URLSearchParams();
  for (const [k, v] of Object.entries(input)) {
    if (v !== undefined && v !== null) params.set(k, String(v));
  }
  const qs = params.toString();
  const url = qs ? \`${base}${urlPath}?\${qs}\` : "${base}${urlPath}";`
      : '';

  const fetchUrl = method === 'GET' ? 'url' : `"${base}${urlPath}"`;
  const fetchBody = method === 'GET' ? '' : `\n    body: JSON.stringify(input),`;
  const request = `const response = await fetch(${fetchUrl}, {
    method: "${method}",
    ...clientFetchInit("${method}", options?.headers),${fetchBody}
    signal: options?.signal,
  });
  if (!response.ok) {
    ${readErrorBody}
    throw Object.assign(new Error(err.message ?? \`Request failed: \${response.status}\`), {
      status: response.status,
      code: err.code,
      metadata: err.metadata,
    });
  }
  const { data } = (await response.json()) as { data: ${resultType} };
  return data;`;

  if (method === 'GET' && hasSharedQueries(config)) {
    return `${jsdoc}export async function ${fnName}(
  input: ${pascal}Input,
  options?: { headers?: Record<string, string>; signal?: AbortSignal },
): Promise<${resultType}> {${queryParams}
  const run = async (): Promise<${resultType}> => {
    ${request.replace(/\n/g, '\n  ')}
  };
  // A call with its own AbortSignal is never shared: aborting it must not abort others.
  if (options?.signal) return run();
  return sharedQuery(url, options?.headers, run);
}`;
  }

  return `${jsdoc}export async function ${fnName}(
  input: ${pascal}Input,
  options?: { headers?: Record<string, string>; signal?: AbortSignal },
): Promise<${resultType}> {${queryParams}
  ${method === 'GET' ? request : mutationRequest(request, config)}
}`;
}

// ── React Hook Generator ──

/** Generate a React hook for a query capability */
export function generateQueryHook(cap: CapabilityContract, config?: ClientGeneratorConfig): string {
  const hookName = `use${toPascalCase(cap.name)}`;
  const fnName = toCamelCase(cap.name);
  const pascal = toPascalCase(cap.name);
  const jsdoc = config?.includeJsDoc
    ? `/** Hook for ${cap.description ?? cap.name} (query) */\n`
    : '';
  const shared = hasSharedQueries(config);
  const callExpr = shared ? `${fnName}(input)` : `${fnName}(input, { signal: controller.signal })`;
  const abortInit = shared ? '' : '\n    const controller = new AbortController();';
  const abortCleanup = shared ? '' : ' controller.abort();';

  return `${jsdoc}export function ${hookName}(input: ${pascal}Input, options?: { onError?: (err: Error) => void }) {
  const [data, setData] = useState<${pascal}Output | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<Error | null>(null);
  const onErrorRef = useRef(options?.onError);
  onErrorRef.current = options?.onError;
  const inputKey = JSON.stringify(input);

  useEffect(() => {
    let cancelled = false;${abortInit}
    setLoading(true);
    ${callExpr}
      .then((result) => { if (!cancelled) setData(result); })
      .catch((err) => {
        if (cancelled || (err instanceof Error && err.name === "AbortError")) return;
        const e = err instanceof Error ? err : new Error(String(err));
        setError(e);
        if (onErrorRef.current) onErrorRef.current(e);
        else toast.error(e.message);
      })
      .finally(() => { if (!cancelled) setLoading(false); });
    return () => { cancelled = true;${abortCleanup} };
  }, [inputKey]);

  return { data, loading, error };
}`;
}

/** Generate a React hook for a mutation capability (action/job) */
export function generateMutationHook(
  cap: CapabilityContract,
  config?: ClientGeneratorConfig,
): string {
  const hookName = `use${toPascalCase(cap.name)}`;
  const fnName = toCamelCase(cap.name);
  const pascal = toPascalCase(cap.name);
  const jsdoc = config?.includeJsDoc
    ? `/** Hook for ${cap.description ?? cap.name} (${cap.kind}) */\n`
    : '';

  return `${jsdoc}export function ${hookName}(options?: { onError?: (err: Error) => void }) {
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<Error | null>(null);
  const [data, setData] = useState<${clientResultType(cap)} | null>(null);
  const onErrorRef = useRef(options?.onError);
  onErrorRef.current = options?.onError;

  const mutate = useCallback(async (input: ${pascal}Input) => {
    setLoading(true);
    setError(null);
    try {
      const result = await ${fnName}(input);
      setData(result);
      return result;
    } catch (e) {
      const err = e instanceof Error ? e : new Error(String(e));
      setError(err);
      if (onErrorRef.current) onErrorRef.current(err);
      else toast.error(err.message);
      throw err;
    } finally {
      setLoading(false);
    }
  }, []);

  const reset = useCallback(() => { setData(null); setError(null); }, []);

  return { mutate, data, loading, error, reset };
}`;
}

/** Generate the appropriate hook based on capability kind */
export function generateReactHook(cap: CapabilityContract, config?: ClientGeneratorConfig): string {
  return cap.kind === 'query' ? generateQueryHook(cap, config) : generateMutationHook(cap, config);
}

// ── Flow Trigger Generator ──

export interface FlowTriggerInput {
  name: string;
  domain?: string;
  description?: string;
}

/** Generate a flow trigger function */
export function generateFlowTrigger(
  flow: FlowTriggerInput,
  config?: ClientGeneratorConfig,
): string {
  const fnName = `start${toPascalCase(flow.name)}`;
  const pascal = toPascalCase(flow.name);
  const base = config?.baseUrl ?? '';
  const domain = flow.domain ?? 'flows';
  const urlPath = `/api/${domain}/${toKebabCase(flow.name)}/start`;

  const jsdoc = config?.includeJsDoc ? `/** Start flow: ${flow.description ?? flow.name} */\n` : '';

  const request = `const response = await fetch("${base}${urlPath}", {
    method: "POST",
    ...clientFetchInit("POST", options?.headers),
    body: JSON.stringify(input),
  });
  if (!response.ok) {
    ${readErrorBody}
    throw Object.assign(new Error(err.message ?? \`Flow start failed: \${response.status}\`), {
      status: response.status,
      code: err.code,
    });
  }
  return await response.json() as { executionId: string; status: string };`;

  return `${jsdoc}export async function ${fnName}(
  input: ${pascal}FlowInput,
  options?: { headers?: Record<string, string> },
): Promise<{ executionId: string; status: string }> {
  ${mutationRequest(request, config)}
}`;
}

// ── Response/Error Types ──

/** Generate common response and error types */
export function generateErrorTypes(): string {
  return `export interface PlumbusApiError {
  status: number;
  code?: string;
  message: string;
  metadata?: Record<string, unknown>;
}

export function isPlumbusApiError(error: unknown): error is PlumbusApiError {
  return typeof error === "object" && error !== null && "status" in error && "message" in error;
}`;
}

// ── Full Client Module Generator ──

/** Generate a complete typed client module from capabilities and flows */
export function generateClientModule(
  capabilities: CapabilityContract[],
  flows: FlowTriggerInput[],
  options?: ClientGeneratorConfig,
): string {
  const config = clientConfigFor(capabilities, options);
  const lines: string[] = [
    '// Auto-generated by @plumbus/ui — do not edit',
    '',
    generateErrorTypes(),
    '',
  ];
  if (capabilities.length || flows.length) {
    lines.push(generateClientFetchHelpers(config), '');
  }

  // Type definitions
  for (const cap of capabilities) {
    lines.push(generateCapabilityTypes(cap));
    lines.push('');
  }
  for (const flow of flows) {
    lines.push(`export type ${toPascalCase(flow.name)}FlowInput = Record<string, unknown>;`);
    lines.push('');
  }

  // Client functions
  for (const cap of capabilities) {
    lines.push(generateTypedClient(cap, config));
    lines.push('');
  }

  // Flow triggers
  for (const flow of flows) {
    lines.push(generateFlowTrigger(flow, config));
    lines.push('');
  }

  return lines.join('\n');
}

/** Generate a React hooks module from capabilities */
export function generateHooksModule(
  capabilities: CapabilityContract[],
  config?: ClientGeneratorConfig,
): string {
  const toastPkg = config?.toastImport ?? 'sonner';
  if (!capabilities.length) return `${GENERATED_HEADER}\nexport {};\n`;
  const reactImports = [
    'useState',
    ...(capabilities.some((cap) => cap.kind === 'query') ? ['useEffect'] : []),
    ...(capabilities.some((cap) => cap.kind !== 'query') ? ['useCallback'] : []),
    'useRef',
  ];
  const lines: string[] = [
    GENERATED_HEADER,
    `import { ${reactImports.join(', ')} } from "react";`,
    `import { toast } from "${toastPkg}";`,
    '',
  ];

  // Import types from client
  for (const cap of capabilities) {
    const pascal = toPascalCase(cap.name);
    lines.push(`import type { ${pascal}Input, ${pascal}Output } from "../lib/client";`);
    lines.push(`import { ${toCamelCase(cap.name)} } from "../lib/client";`);
  }
  lines.push('');

  for (const cap of capabilities) {
    lines.push(generateReactHook(cap, config));
    lines.push('');
  }

  return lines.join('\n');
}

// ── Split Client / Hooks Modules ──
// The single-file client puts every endpoint in one module, so every page that imports
// one function loads all of them: bundlers keep a module whole. The split layout gives
// each endpoint (and each hook) its own module behind the same `lib/client.ts` and
// `hooks/hooks.ts` entry points, and marks the per-endpoint folders side-effect free
// (a `package.json` with `"sideEffects": false`) so a page bundles only what it calls.
// Imports from the entry points are unchanged.

export interface GeneratedModuleFile {
  /** Path relative to the generation root, e.g. `lib/client/getInvoice.ts`. */
  path: string;
  content: string;
}

const GENERATED_HEADER = '// Auto-generated by @plumbus/ui — do not edit';
const SIDE_EFFECT_FREE = `${JSON.stringify({ sideEffects: false }, null, 2)}\n`;

/** `./auth` as seen from `lib/client.ts`, rewritten for a module one folder deeper. */
function nestedImport(specifier: string): string {
  if (specifier.startsWith('./')) return `../${specifier.slice(2)}`;
  if (specifier.startsWith('../')) return `../${specifier}`;
  return specifier;
}

function capabilityTypeNames(cap: CapabilityContract): string[] {
  const pascal = toPascalCase(cap.name);
  return [`${pascal}Input`, `${pascal}Output`];
}

/** Generate the split client: entry barrel, shared runtime, types, one module per endpoint. */
export function generateSplitClientFiles(
  capabilities: CapabilityContract[],
  flows: FlowTriggerInput[],
  options?: ClientGeneratorConfig,
): GeneratedModuleFile[] {
  const config = clientConfigFor(capabilities, options);
  const ext = config?.importExtension ?? '';
  const helpers = generateClientFetchHelpers(config, nestedImport(authImportPath(config)), true);
  const typeBlocks = [
    ...capabilities.map((cap) => generateCapabilityTypes(cap)),
    ...flows.map(
      (flow) => `export type ${toPascalCase(flow.name)}FlowInput = Record<string, unknown>;`,
    ),
  ];
  const typeNames = [
    ...capabilities.flatMap(capabilityTypeNames),
    ...flows.map((flow) => `${toPascalCase(flow.name)}FlowInput`),
  ];

  const files: GeneratedModuleFile[] = [
    {
      path: 'lib/client/_runtime.ts',
      content: [GENERATED_HEADER, '', generateErrorTypes(), '', helpers, ''].join('\n'),
    },
    {
      path: 'lib/client/_types.ts',
      content: [GENERATED_HEADER, '', typeBlocks.join('\n\n'), ''].join('\n'),
    },
    { path: 'lib/client/package.json', content: SIDE_EFFECT_FREE },
  ];

  const barrel = [
    GENERATED_HEADER,
    `export type { PlumbusApiError } from "./client/_runtime${ext}";`,
    `export { isPlumbusApiError } from "./client/_runtime${ext}";`,
  ];
  if (typeNames.length > 0) {
    barrel.push(
      `export type {\n${typeNames.map((n) => `  ${n},`).join('\n')}\n} from "./client/_types${ext}";`,
    );
  }

  const sharedQueries = hasSharedQueries(config);
  if (exportsClearQueryCache(config)) {
    barrel.push(`export { clearQueryCache } from "./client/_runtime${ext}";`);
  }
  for (const cap of capabilities) {
    const fnName = capabilityClientFnName(cap);
    const shared = sharedQueries
      ? cap.kind === 'query'
        ? ', sharedQuery'
        : ', forgetSharedQueries'
      : '';
    files.push({
      path: `lib/client/${fnName}.ts`,
      content: [
        GENERATED_HEADER,
        `import type { ${capabilityTypeNames(cap).join(', ')} } from "./_types${ext}";`,
        `import { clientFetchInit${shared} } from "./_runtime${ext}";`,
        '',
        generateTypedClient(cap, config),
        '',
      ].join('\n'),
    });
    barrel.push(`export { ${fnName} } from "./client/${fnName}${ext}";`);
  }
  for (const flow of flows) {
    const fnName = flowTriggerFnName(flow);
    files.push({
      path: `lib/client/${fnName}.ts`,
      content: [
        GENERATED_HEADER,
        `import type { ${toPascalCase(flow.name)}FlowInput } from "./_types${ext}";`,
        `import { clientFetchInit${sharedQueries ? ', forgetSharedQueries' : ''} } from "./_runtime${ext}";`,
        '',
        generateFlowTrigger(flow, config),
        '',
      ].join('\n'),
    });
    barrel.push(`export { ${fnName} } from "./client/${fnName}${ext}";`);
  }
  files.unshift({ path: 'lib/client.ts', content: `${barrel.join('\n')}\n` });
  return files;
}

/** Generate split hooks: `hooks/hooks.ts` barrel plus one module per hook. */
export function generateSplitHooksFiles(
  capabilities: CapabilityContract[],
  config?: ClientGeneratorConfig,
): GeneratedModuleFile[] {
  const ext = config?.importExtension ?? '';
  const toastPkg = config?.toastImport ?? 'sonner';
  const files: GeneratedModuleFile[] = [
    { path: 'hooks/generated/package.json', content: SIDE_EFFECT_FREE },
  ];
  const barrel = [GENERATED_HEADER];
  for (const cap of capabilities) {
    const hookName = `use${toPascalCase(cap.name)}`;
    const fnName = capabilityClientFnName(cap);
    const isQuery = cap.kind === 'query';
    const reactImports = isQuery ? 'useState, useEffect, useRef' : 'useState, useCallback, useRef';
    files.push({
      path: `hooks/generated/${hookName}.ts`,
      content: [
        GENERATED_HEADER,
        `import { ${reactImports} } from "react";`,
        `import { toast } from "${toastPkg}";`,
        `import type { ${capabilityTypeNames(cap).join(', ')} } from "../../lib/client/_types${ext}";`,
        `import { ${fnName} } from "../../lib/client/${fnName}${ext}";`,
        '',
        generateReactHook(cap, config),
        '',
      ].join('\n'),
    });
    barrel.push(`export { ${hookName} } from "./generated/${hookName}${ext}";`);
  }
  files.unshift({ path: 'hooks/hooks.ts', content: `${barrel.join('\n')}\n` });
  return files;
}
