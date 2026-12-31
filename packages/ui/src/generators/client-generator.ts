// ── Typed API Client Generator ──
// Generates typed fetch-based API clients, React hooks, and flow trigger functions
// from capability contracts and flow definitions.

import { capabilityHttpMethod, isApiExposed, type CapabilityContract } from '@plumbus/core';
import { z } from '@plumbus/core/zod';
import { zod3Def } from './zod3-def.js';

/** Fetch/hook wrappers target HTTP routes. Operator-only capabilities are not `exposeAs: ['api']`. */
function httpApiCapabilities(capabilities: CapabilityContract[]): CapabilityContract[] {
  return capabilities.filter((cap) => isApiExposed(cap) && cap.kind !== 'eventHandler');
}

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
   * Sharing is partitioned by the caller's credentials (bearer header, or the session's
   * CSRF token), and a change of credentials drops the running requests from the share.
   * Default off.
   */
  dedupeQueries?: boolean;
  /**
   * Opt-in browser cache for query answers, in milliseconds. When > 0, queries are shared as
   * with `dedupeQueries` and a successful answer is reused for up to `queryCacheTtlMs` ms
   * (at most 256 entries, each caller gets its own copy). Any change sent through this client,
   * a flow start, a change of credentials and `clearQueryCache()` empty it, so a re-read after
   * a change is always answered by the server. Streamed answers are never cached.
   * Default: 0 (off).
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

/**
 * Whether a capability answers with bytes (`output: streamedBodyOutput` in `@plumbus/core`).
 * Read from the schema's metadata rather than imported, so this generator keeps working with a
 * core that predates streamed answers (none of whose capabilities can carry the mark).
 */
export function isStreamedOutput(cap: Pick<CapabilityContract, 'output'>): boolean {
  const schema = cap.output as unknown as { meta?: () => Record<string, unknown> | undefined };
  if (typeof schema?.meta !== 'function') return false;
  try {
    return schema.meta()?.plumbusBody === 'stream';
  } catch {
    return false;
  }
}

/**
 * The upload field of a capability (`streamedUploadInput` in `@plumbus/core`), read from the
 * input schema's metadata so this generator keeps working with a core without uploads.
 */
export function uploadFieldOf(cap: Pick<CapabilityContract, 'input'>): string | undefined {
  const shape = (cap.input as unknown as { shape?: Record<string, unknown> }).shape;
  if (!shape || typeof shape !== 'object') return undefined;
  for (const [field, schema] of Object.entries(shape)) {
    const meta = (schema as { meta?: () => Record<string, unknown> | undefined } | null)?.meta;
    if (typeof meta !== 'function') continue;
    try {
      if (meta.call(schema)?.plumbusUpload) return field;
    } catch {
      // not a zod 4 schema with metadata
    }
  }
  return undefined;
}

/** The input schema without its upload field (the fields the client sends beside the body). */
function uploadFieldsSchema(cap: CapabilityContract, field: string): CapabilityContract['input'] {
  const omit = (cap.input as unknown as { omit?: (mask: Record<string, true>) => unknown }).omit;
  return (
    typeof omit === 'function' ? omit.call(cap.input, { [field]: true }) : cap.input
  ) as CapabilityContract['input'];
}

/** Client export name for a capability (matches `generateTypedClient`). */
export function capabilityClientFnName(cap: Pick<CapabilityContract, 'name'>): string {
  return toCamelCase(cap.name);
}

/** Client export name for a flow trigger (matches `generateFlowTrigger`). */
export function flowTriggerFnName(flow: FlowTriggerInput): string {
  return `start${toPascalCase(flow.name)}`;
}

/** The declared method where a capability states one; the kind's default otherwise. */
function httpMethod(cap: CapabilityContract): string {
  return capabilityHttpMethod(cap);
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

/**
 * The success envelope, removed where the client meets it.
 *
 * A route answers `{ data: <capability output> }` (`route-generator.ts`), and a partner API route
 * answers `{ ok, data, meta }`. Both are deliberate and stay on the wire — the OpenAPI documents
 * describe them, and the SDKs generated from those documents depend on them.
 *
 * What a *caller of this client* is handed, though, must be the output its return type promises.
 * Returning the envelope under an unenveloped type is a lie the compiler cannot catch: every
 * property access type-checks and every one of them is `undefined` at run time. So the envelope
 * comes off here, in the generated client, once — rather than in each application, where an
 * unwrapping wrapper would be a re-implementation of the client each app has to keep in step.
 *
 * A body is an envelope only when it carries `data` **and** nothing beyond the envelope's own
 * keys. A capability whose output has a `data` field of its own alongside anything else is
 * therefore passed through untouched, which is the conservative half of the ambiguity: a payload
 * that is genuinely `{ data: ... }` and nothing else is indistinguishable from an envelope, and
 * unwrapping it is the same answer the platform's own callers already assume.
 */
const unwrapEnvelopeHelper = (
  exp: string,
) => `const ENVELOPE_KEYS = new Set(["data", "ok", "meta"]);

${exp}function unwrapEnvelope<T>(body: unknown): T {
  if (
    body !== null &&
    typeof body === "object" &&
    !Array.isArray(body) &&
    "data" in body &&
    Object.keys(body).every((key) => ENVELOPE_KEYS.has(key))
  ) {
    return (body as { data: T }).data;
  }
  return body as T;
}`;

/** Capability marker read by `plumbus ui generate --query-cache-ttl` to verify `@plumbus/ui` supports TTL query caching. */
export const supportsQueryCacheTtl = true;

const QueryCacheTtlMs = z.number().int().min(0).catch(0);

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

/**
 * Whether callers of a capability can share one answer. A streamed answer is a Response, which can
 * be read once, and an upload sends its own file.
 */
function isShareableQuery(cap: CapabilityContract): boolean {
  return cap.kind === 'query' && !isStreamedOutput(cap) && uploadFieldOf(cap) === undefined;
}

/** A client without a query to share has no query state for its changes to forget. */
function clientConfigFor(
  capabilities: CapabilityContract[],
  config?: ClientGeneratorConfig,
): ClientGeneratorConfig | undefined {
  return capabilities.some(isShareableQuery)
    ? config
    : { ...config, dedupeQueries: false, queryCacheTtlMs: 0 };
}

/** The parts of the shared-query helper that only the opt-in TTL cache needs. */
const queryCacheParts = (cacheTtlMs: number) =>
  cacheTtlMs <= 0
    ? { state: '', read: '', epoch: '', store: '', forget: '' }
    : {
        state: `
const QUERY_CACHE_TTL_MS = ${cacheTtlMs};
const QUERY_CACHE_MAX_ENTRIES = 256;
const queryCache = new Map<string, { value: unknown; expiresAt: number }>();
let queryCacheEpoch = 0;

function rememberQuery(key: string, value: unknown): void {
  queryCache.delete(key);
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
`,
        read: `
  const cached = queryCache.get(partitioned);
  if (cached !== undefined) {
    queryCache.delete(partitioned);
    if (cached.expiresAt > Date.now()) {
      queryCache.set(partitioned, cached);
      return Promise.resolve(structuredClone(cached.value) as T);
    }
  }`,
        epoch: `
    const epoch = queryCacheEpoch;`,
        store: `
      .then((value) => {
        // Sent before a change: its answer may be from before it, so it is not kept.
        if (epoch === queryCacheEpoch) rememberQuery(partitioned, value);
        return value;
      })`,
        forget: `
  queryCacheEpoch += 1;
  queryCache.clear();`,
      };

/**
 * `identity` is an expression, evaluated on every shared call, that changes whenever the
 * caller's credentials do: the bearer header, or (session transport) the session-bound CSRF
 * token that `loadSession()` sets. It partitions the shared requests, so a call made after
 * an account switch never joins a request sent as the previous account.
 */
const sharedQueryHelper = (exp: string, identity: string, cacheTtlMs: number) => {
  const cache = queryCacheParts(cacheTtlMs);
  return `type InFlightQuery<T> = {
  promise: Promise<T>;
  controller: AbortController;
  callers: number;
};
const inFlightQueries = new Map<string, InFlightQuery<unknown>>();
let sharedQueriesIdentity: string | undefined;
${cache.state}
function sharedQueryAbortError(signal: AbortSignal): unknown {
  if (signal.reason !== undefined) return signal.reason;
  const err = new Error("The operation was aborted.");
  err.name = "AbortError";
  return err;
}

// Concurrent identical GET calls made as the same caller share one request; each caller
// gets its own copy. Aborting one caller's signal rejects only that caller; the underlying
// request aborts only when every attached caller has aborted. A change of credentials drops
// every request sent with the old ones.
${exp}function sharedQuery<T>(
  key: string,
  run: (signal: AbortSignal) => Promise<T>,
  signal?: AbortSignal,
): Promise<T> {
  if (signal?.aborted) return Promise.reject(sharedQueryAbortError(signal));
  // A server module can outlive the request and serve multiple users.
  if (typeof window === "undefined") return run(signal ?? new AbortController().signal);
  const identity = JSON.stringify(${identity});
  if (identity !== sharedQueriesIdentity) {
    forgetSharedQueries();
    sharedQueriesIdentity = identity;
  }
  const partitioned = \`\${identity} \${key}\`;${cache.read}
  let entry = inFlightQueries.get(partitioned) as InFlightQuery<T> | undefined;
  const joining = entry !== undefined;
  if (!entry) {
    const controller = new AbortController();${cache.epoch}
    const request: InFlightQuery<T> = {
      controller,
      callers: 0,
      promise: undefined as unknown as Promise<T>,
    };
    request.promise = run(controller.signal)${cache.store}
      .finally(() => {
        if (inFlightQueries.get(partitioned) === request) inFlightQueries.delete(partitioned);
      });
    inFlightQueries.set(partitioned, request);
    entry = request;
  }
  entry.callers += 1;
  const shared = entry;
  const delivered = joining
    ? shared.promise.then((value) => structuredClone(value))
    : shared.promise;
  if (!signal) return delivered;
  return new Promise<T>((resolve, reject) => {
    let settled = false;
    const onAbort = () => {
      if (settled) return;
      settled = true;
      shared.callers -= 1;
      if (shared.callers === 0) {
        if (inFlightQueries.get(partitioned) === shared) inFlightQueries.delete(partitioned);
        shared.controller.abort();
      }
      reject(sharedQueryAbortError(signal));
    };
    if (signal.aborted) {
      onAbort();
      return;
    }
    signal.addEventListener("abort", onAbort, { once: true });
    delivered.then(
      (value) => {
        if (settled) return;
        settled = true;
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (err) => {
        if (settled) return;
        settled = true;
        signal.removeEventListener("abort", onAbort);
        reject(err);
      },
    );
  });
}

// A change makes the answer of a query that is running stale: later queries go to the server.
// Called when a change is sent and again when it has ended: a query sent in between may have
// been answered from before the change, and a re-read after it must not join that one.
${exp}function forgetSharedQueries(): void {
  inFlightQueries.clear();${cache.forget}
}`;
};

function generateClientFetchHelpers(
  config?: ClientGeneratorConfig,
  authImport = authImportPath(config),
  exportHelpers = false,
): string {
  const transport = config?.authTransport ?? 'session';
  const exp = exportHelpers ? 'export ' : '';
  const identity = transport === 'session' ? 'csrfHeaders("POST")' : 'getAuthHeaders()';
  const share = hasSharedQueries(config);
  // An application's own auth module may not have this export, which came later. The leading
  // underscore keeps the name apart from those of capabilities in the same file.
  const authExtras = share ? `import * as _authModule from "${authImport}";\n` : '';
  const shared = share
    ? `\n\n${sharedQueryHelper(exp, identity, resolveQueryCacheTtlMs(config))}

(
  _authModule as unknown as {
    registerQueryCacheInvalidator?: (clear: () => void) => unknown;
  }
).registerQueryCacheInvalidator?.(forgetSharedQueries);${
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
  const hasBody = method !== "GET" && method !== "HEAD";
  return {
    credentials: "include",
    headers: {
      ...(hasBody ? { "Content-Type": "application/json" } : {}),
      ...csrfHeaders(method),
      ...headers,
    },
  };
}

${unwrapEnvelopeHelper(exp)}
${idempotencyHelpers(exp)}${shared}`;
  }

  return `import { getAuthHeaders } from "${authImport}";
${authExtras}
${exp}function clientFetchInit(
  method: string,
  headers?: Record<string, string>,
): { headers: Record<string, string> } {
  const hasBody = method !== "GET" && method !== "HEAD";
  return {
    headers: {
      ...(hasBody ? { "Content-Type": "application/json" } : {}),
      ...getAuthHeaders(),
      ...headers,
    },
  };
}

${unwrapEnvelopeHelper(exp)}
${idempotencyHelpers(exp)}${shared}`;
}

const idempotencyKeyHelper = `
/**
 * A caller-generated idempotency key for a state-changing call (one per invocation). The
 * platform demands one on every declared-idempotent operation and replays the first answer
 * for a retry that carries the same key and input. \`crypto.randomUUID\` is unavailable on a
 * plain-http origin, so the fallback draws random bytes instead of throwing.
 */
export function clientIdempotencyKey(): string {
  const c = globalThis.crypto;
  if (c && typeof c.randomUUID === "function") {
    try {
      return c.randomUUID();
    } catch {
      // insecure context: fall through
    }
  }
  const bytes = new Uint8Array(16);
  if (c && typeof c.getRandomValues === "function") c.getRandomValues(bytes);
  else for (let i = 0; i < bytes.length; i += 1) bytes[i] = Math.floor(Math.random() * 256);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}`;

const idempotencyHelpers = (exp: string) => `${idempotencyKeyHelper}

/** Adds a fresh Idempotency-Key unless the caller supplied one. */
${exp}function withIdempotencyKey(headers?: Record<string, string>): Record<string, string> {
  const merged = { ...(headers ?? {}) };
  if (!Object.keys(merged).some((k) => k.toLowerCase() === "idempotency-key")) {
    merged["Idempotency-Key"] = clientIdempotencyKey();
  }
  return merged;
}
`;

// ── Zod Schema → TypeScript Type String ──

function getZodDef(schema: unknown): Record<string, unknown> | null {
  return zod3Def(schema);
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
          const nullable = isFieldNullable(fieldSchema);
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

/**
 * Whether a field may be `null`, seen through the wrappers a schema author writes around it.
 *
 * `.nullable()` and `.optional()` compose in either order, and the idiomatic order for "may be
 * omitted, and may be sent as null to clear it" is `.nullable().optional()` — which puts
 * `ZodOptional` outermost. A flat check on the outer type name therefore reported such a field as
 * non-nullable, and the generated client typed it `string | undefined`: the capability accepted a
 * `null` that no caller of the client could construct, so a clearable field became write-only.
 *
 * This recurses the same way `isFieldOptional` does, and for the same reason.
 */
function isFieldNullable(schema: unknown): boolean {
  const def = getZodDef(schema);
  if (!def) return false;
  const tn = typeof def.typeName === 'string' ? def.typeName : '';
  if (tn === 'ZodNullable') return true;
  if ((tn === 'ZodOptional' || tn === 'ZodDefault') && def.innerType) {
    return isFieldNullable(def.innerType);
  }
  // See through .refine/.superRefine/.transform to the source schema, as above.
  if (tn === 'ZodEffects' && def.schema) return isFieldNullable(def.schema);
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
  // An upload's file is passed beside the input (`request.body`), not in it.
  const upload = uploadFieldOf(cap);
  const inputType = zodSchemaToTypeString(
    upload ? uploadFieldsSchema(cap, upload) : cap.input,
    '',
    'input',
  );
  // A streamed answer reaches the caller as the fetch Response: read it with `blob()`,
  // `body` (a ReadableStream) or save it, without the bytes passing through JSON.
  const outputType = isStreamedOutput(cap)
    ? 'Response'
    : zodSchemaToTypeString(cap.output, '', 'output');
  return `export type ${pascal}Input = ${inputType};
export type ${pascal}Output = ${outputType};`;
}

// ── Client Function Generator ──

/**
 * The body of a change's client function, forgetting the shared queries when it is sent and again
 * when it has ended: its answer read, refused or lost. No later query may join one sent before that.
 */
function forgettingSharedQueries(body: string): string {
  return `forgetSharedQueries();
  try {
    ${body.replace(/\n(?=.)/g, '\n  ')}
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
  const method = httpMethod(cap);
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

  const streamed = isStreamedOutput(cap);
  if (uploadFieldOf(cap)) return generateUploadClient(cap, config, streamed);
  const fetchUrl = method === 'GET' ? 'url' : `"${base}${urlPath}"`;
  const fetchBody = method === 'GET' ? '' : `\n    body: JSON.stringify(input),`;
  // Every state-changing call carries an Idempotency-Key (one per invocation) unless the
  // caller supplied its own; a read never does.
  const fetchHeaders =
    method === 'GET' ? 'options?.headers' : 'withIdempotencyKey(options?.headers)';

  const isQuery = cap.kind === 'query';
  const forgets = !isQuery && hasSharedQueries(config);
  const request = `const response = await fetch(${fetchUrl}, {
    method: "${method}",
    ...clientFetchInit("${method}", ${fetchHeaders}),${fetchBody}
    signal: options?.signal,
    keepalive: options?.keepalive,
  });
  if (!response.ok) {
    const body = await response.json().catch(() => ({}));
    const err = body.error ?? body;
    throw Object.assign(new Error(err.message ?? \`Request failed: \${response.status}\`), {
      status: response.status,
      code: err.code,
      metadata: err.metadata,
      requestId: plumbusRequestIdOf(body, response),
    });
  }
  ${streamed ? 'return response;' : `return unwrapEnvelope<${pascal}Output>(await response.json());`}`;

  // A Response can be read once, so a streamed answer is never shared between callers.
  // Any read-only query capability (GET or POST-with-body) shares concurrent identical calls
  // and never clears in-flight shared queries; only mutations (action/job) call forgetSharedQueries().
  if (hasSharedQueries(config) && isShareableQuery(cap)) {
    const sharedRequest = request.replace('signal: options?.signal,', 'signal,');
    const cacheKey =
      method === 'GET'
        ? `options?.headers ? \`\${url} \${JSON.stringify(options.headers)}\` : url`
        : `\`${method} ${base}${urlPath} \${JSON.stringify(input)}\${options?.headers ? \` \${JSON.stringify(options.headers)}\` : ""}\``;
    return `${jsdoc}export async function ${fnName}(
  input: ${pascal}Input,
  options?: { headers?: Record<string, string>; signal?: AbortSignal; keepalive?: boolean },
): Promise<${pascal}Output> {${queryParams}
  const run = async (signal: AbortSignal): Promise<${pascal}Output> => {
    ${sharedRequest.replace(/\n/g, '\n  ')}
  };
  return sharedQuery(
    ${cacheKey},
    run,
    options?.signal,
  );
}`;
  }

  return `${jsdoc}export async function ${fnName}(
  input: ${pascal}Input,
  options?: { headers?: Record<string, string>; signal?: AbortSignal; keepalive?: boolean },
): Promise<${pascal}Output> {${queryParams}
  ${forgets ? forgettingSharedQueries(request) : request}
}`;
}

/**
 * Client of a capability taking an upload: the file is the request body (sent as is, never as
 * JSON or base64) and the other fields travel in the `x-plumbus-input` header (base64url JSON),
 * so a token among them never appears in a URL.
 */
function generateUploadClient(
  cap: CapabilityContract,
  config: ClientGeneratorConfig | undefined,
  streamed: boolean,
): string {
  const fnName = toCamelCase(cap.name);
  const pascal = toPascalCase(cap.name);
  const method = httpMethod(cap);
  const url = `${config?.baseUrl ?? ''}${capabilityPath(cap.domain, cap.name)}`;
  const jsdoc = config?.includeJsDoc
    ? `/** ${cap.description ?? `${cap.kind} — ${cap.name}`} (upload: pass the file as request.body) */\n`
    : '';
  const request = `const json = new TextEncoder().encode(JSON.stringify(input));
  let binary = "";
  for (const byte of json) binary += String.fromCharCode(byte);
  const fields = btoa(binary).replace(/\\+/g, "-").replace(/\\//g, "_").replace(/=+$/, "");
  const contentType =
    request.contentType ??
    (typeof Blob !== "undefined" && request.body instanceof Blob && request.body.type
      ? request.body.type
      : "application/octet-stream");
  const init = clientFetchInit(
    "${method}",
    withIdempotencyKey({ ...request.headers, "Content-Type": contentType, "x-plumbus-input": fields }),
  );
  const response = await fetch("${url}", {
    method: "${method}",
    ...init,
    body: request.body as BodyInit,
    signal: request.signal,
  });
  if (!response.ok) {
    const body = await response.json().catch(() => ({}));
    const err = body.error ?? body;
    throw Object.assign(new Error(err.message ?? \`Request failed: \${response.status}\`), {
      status: response.status,
      code: err.code,
      metadata: err.metadata,
      requestId: plumbusRequestIdOf(body, response),
    });
  }
  ${streamed ? 'return response;' : `return unwrapEnvelope<${pascal}Output>(await response.json());`}`;
  return `${jsdoc}export async function ${fnName}(
  input: ${pascal}Input,
  request: {
    body: Blob | ArrayBuffer | Uint8Array;
    contentType?: string;
    headers?: Record<string, string>;
    signal?: AbortSignal;
  },
): Promise<${pascal}Output> {
  ${cap.kind !== 'query' && hasSharedQueries(config) ? forgettingSharedQueries(request) : request}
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
  const callExpr = `${fnName}(input, { signal: controller.signal })`;
  const abortInit = '\n    const controller = new AbortController();';
  const abortCleanup = ' controller.abort();';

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

  const upload = uploadFieldOf(cap) !== undefined;
  return `${jsdoc}export function ${hookName}(options?: { onError?: (err: Error) => void }) {
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<Error | null>(null);
  const [data, setData] = useState<${pascal}Output | null>(null);
  const onErrorRef = useRef(options?.onError);
  onErrorRef.current = options?.onError;

  const mutate = useCallback(async (input: ${pascal}Input, request${upload ? '' : '?'}: Parameters<typeof ${fnName}>[1]) => {
    setLoading(true);
    setError(null);
    try {
      const result = await ${fnName}(input, request);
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

/** A query runs when its component mounts, unless it needs a file: then the caller sends it. */
function runsOnMount(cap: CapabilityContract): boolean {
  return cap.kind === 'query' && uploadFieldOf(cap) === undefined;
}

/** Generate the appropriate hook based on capability kind */
export function generateReactHook(cap: CapabilityContract, config?: ClientGeneratorConfig): string {
  return runsOnMount(cap) ? generateQueryHook(cap, config) : generateMutationHook(cap, config);
}

// ── Flow Trigger Generator ──

export interface FlowTriggerInput {
  /** Explicit HTTP start route supplied by the host; flow discovery alone exposes no route. */
  startPath?: string;
  name: string;
  domain?: string;
  description?: string;
}

/** Generate a flow trigger function */
export function generateFlowTrigger(
  flow: FlowTriggerInput,
  config?: ClientGeneratorConfig,
): string {
  if (!flow.startPath) return '';
  const fnName = `start${toPascalCase(flow.name)}`;
  const pascal = toPascalCase(flow.name);
  const base = config?.baseUrl ?? '';
  const urlPath = flow.startPath;

  const jsdoc = config?.includeJsDoc ? `/** Start flow: ${flow.description ?? flow.name} */\n` : '';

  const request = `const response = await fetch(${JSON.stringify(`${base}${urlPath}`)}, {
    method: "POST",
    ...clientFetchInit("POST", withIdempotencyKey(options?.headers)),
    body: JSON.stringify(input),
    keepalive: options?.keepalive,
  });
  if (!response.ok) {
    const body = await response.json().catch(() => ({}));
    const err = body.error ?? body;
    throw Object.assign(new Error(err.message ?? \`Flow start failed: \${response.status}\`), {
      status: response.status,
      code: err.code,
      requestId: plumbusRequestIdOf(body, response),
    });
  }
  return unwrapEnvelope<{ executionId: string; status: string }>(await response.json());`;
  return `${jsdoc}export async function ${fnName}(
  input: ${pascal}FlowInput,
  options?: { headers?: Record<string, string>; keepalive?: boolean },
): Promise<{ executionId: string; status: string }> {
  ${hasSharedQueries(config) ? forgettingSharedQueries(request) : request}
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
  /**
   * The id of the request that failed, when the server named one (\`error.requestId\`, the
   * envelope's \`meta.requestId\` or the \`x-request-id\` header). Show it to the person so they
   * can quote it to support; the server's log and audit trail carry the same id.
   */
  requestId?: string;
}

export function isPlumbusApiError(error: unknown): error is PlumbusApiError {
  return typeof error === "object" && error !== null && "status" in error && "message" in error;
}

export function plumbusRequestIdOf(body: unknown, response: Response): string | undefined {
  const record = typeof body === "object" && body !== null ? (body as Record<string, unknown>) : {};
  for (const holder of [record.error, record.meta]) {
    if (typeof holder === "object" && holder !== null) {
      const id = (holder as { requestId?: unknown }).requestId;
      if (typeof id === "string" && id.length > 0) return id;
    }
  }
  return response.headers?.get?.("x-request-id") ?? undefined;
}`;
}

// ── Full Client Module Generator ──

/**
 * Generate a complete typed client module from capabilities and flows.
 * Only capabilities with `exposeAs: ['api']` get fetch wrappers (event handlers never do).
 */
export function generateClientModule(
  capabilities: CapabilityContract[],
  flows: FlowTriggerInput[],
  options?: ClientGeneratorConfig,
): string {
  const httpCapabilities = httpApiCapabilities(capabilities);
  const config = clientConfigFor(httpCapabilities, options);
  const routedFlows = flows.filter((flow) => flow.startPath);
  const lines: string[] = [
    '// Auto-generated by @plumbus/ui — do not edit',
    '',
    generateErrorTypes(),
    '',
    // Without an endpoint only the public helper is left: the others would be unused.
    httpCapabilities.length || routedFlows.length
      ? generateClientFetchHelpers(config)
      : idempotencyKeyHelper.trimStart(),
    '',
  ];

  // Type definitions
  for (const cap of httpCapabilities) {
    lines.push(generateCapabilityTypes(cap));
    lines.push('');
  }
  for (const flow of routedFlows) {
    lines.push(`export type ${toPascalCase(flow.name)}FlowInput = Record<string, unknown>;`);
    lines.push('');
  }

  // Client functions
  for (const cap of httpCapabilities) {
    lines.push(generateTypedClient(cap, config));
    lines.push('');
  }

  // Flow triggers
  for (const flow of routedFlows) {
    lines.push(generateFlowTrigger(flow, config));
    lines.push('');
  }

  return lines.join('\n');
}

/**
 * Generate a React hooks module from capabilities.
 * Only capabilities with `exposeAs: ['api']` get hooks (event handlers never do).
 */
export function generateHooksModule(
  capabilities: CapabilityContract[],
  config?: ClientGeneratorConfig,
): string {
  const httpCapabilities = httpApiCapabilities(capabilities);
  const toastPkg = config?.toastImport ?? 'sonner';
  if (!httpCapabilities.length) return `${GENERATED_HEADER}\nexport {};\n`;
  const reactImports = [
    'useState',
    ...(httpCapabilities.some(runsOnMount) ? ['useEffect'] : []),
    ...(httpCapabilities.every(runsOnMount) ? [] : ['useCallback']),
    'useRef',
  ];
  const lines: string[] = [
    GENERATED_HEADER,
    `import { ${reactImports.join(', ')} } from "react";`,
    `import { toast } from "${toastPkg}";`,
    '',
  ];

  // Import types from client
  for (const cap of httpCapabilities) {
    const pascal = toPascalCase(cap.name);
    lines.push(`import type { ${pascal}Input, ${pascal}Output } from "../lib/client";`);
    lines.push(`import { ${toCamelCase(cap.name)} } from "../lib/client";`);
  }
  lines.push('');

  for (const cap of httpCapabilities) {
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
  allCapabilities: CapabilityContract[],
  allFlows: FlowTriggerInput[],
  options?: ClientGeneratorConfig,
): GeneratedModuleFile[] {
  // Same surface as `generateClientModule`: API-exposed capabilities, flows with a start route.
  const capabilities = httpApiCapabilities(allCapabilities);
  const flows = allFlows.filter((flow) => flow.startPath);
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
    ...['clientIdempotencyKey', 'isPlumbusApiError', 'plumbusRequestIdOf'].map(
      (name) => `export { ${name} } from "./client/_runtime${ext}";`,
    ),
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
    const code = generateTypedClient(cap, config);
    // Only the helpers the function calls: a streamed answer never unwraps an envelope, and an
    // unused import fails a consumer compiled with `noUnusedLocals`. Its own name is not a call: a
    // capability may be called like a helper.
    const declaration = `function ${fnName}(`;
    const body = code.slice(code.indexOf(declaration) + declaration.length);
    const runtimeImports = [
      'clientFetchInit',
      'plumbusRequestIdOf',
      'unwrapEnvelope',
      'withIdempotencyKey',
      ...(sharedQueries ? ['sharedQuery', 'forgetSharedQueries'] : []),
    ].filter((name) => new RegExp(`\\b${name}\\s*[<(]`).test(body));
    files.push({
      path: `lib/client/${fnName}.ts`,
      content: [
        GENERATED_HEADER,
        `import type { ${capabilityTypeNames(cap).join(', ')} } from "./_types${ext}";`,
        `import { ${runtimeImports.join(', ')} } from "./_runtime${ext}";`,
        '',
        code,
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
        `import { clientFetchInit, plumbusRequestIdOf, unwrapEnvelope, withIdempotencyKey${sharedQueries ? ', forgetSharedQueries' : ''} } from "./_runtime${ext}";`,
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
  allCapabilities: CapabilityContract[],
  config?: ClientGeneratorConfig,
): GeneratedModuleFile[] {
  const capabilities = httpApiCapabilities(allCapabilities);
  const ext = config?.importExtension ?? '';
  const toastPkg = config?.toastImport ?? 'sonner';
  const files: GeneratedModuleFile[] = [
    { path: 'hooks/generated/package.json', content: SIDE_EFFECT_FREE },
  ];
  const barrel = [GENERATED_HEADER];
  for (const cap of capabilities) {
    const hookName = `use${toPascalCase(cap.name)}`;
    const fnName = capabilityClientFnName(cap);
    const reactImports = runsOnMount(cap)
      ? 'useState, useEffect, useRef'
      : 'useState, useCallback, useRef';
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
