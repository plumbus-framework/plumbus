import { createHash, timingSafeEqual } from 'node:crypto';
import { createRequire } from 'node:module';
import type { AuthInfo } from '@modelcontextprotocol/sdk/server/auth/types.js';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import type { RequestInfo as McpRequestInfo } from '@modelcontextprotocol/sdk/types.js';
import {
  CallToolRequestSchema,
  CancelTaskRequestSchema,
  ErrorCode,
  GetTaskPayloadRequestSchema,
  GetTaskRequestSchema,
  ListTasksRequestSchema,
  ListToolsRequestSchema,
  McpError,
} from '@modelcontextprotocol/sdk/types.js';
import {
  assertTransactionalIdempotency,
  buildIdempotencyStoreKey,
  capabilityIdempotencyTtlMs,
  createInMemoryIdempotencyStore,
  dispatchQueuedJob,
  evaluateAccess,
  executeCapability,
  executeIdempotent,
  getCanonicalCapabilityName,
  hashIdempotencyPayload,
  IdempotencyAbortedError,
  IdempotencyConfigError,
  IdempotencyConflictError,
  IdempotencyInProgressError,
  IdempotencyPayloadError,
  type IdempotencyRecord,
  type IdempotencyStore,
  type IdempotencyStoreOptions,
  isInMemoryIdempotencyStore,
  JobExecutionSource,
  requiresTransactionalIdempotency,
  safeParseBounded,
  type AuthContext,
  type CapabilityContract,
  type ContextDependencies,
  type ExecutionContext,
} from '@plumbus/core';
import { createExecutionContext } from '@plumbus/core/runtime';
import { errorToHttpResponse, isPlumbusError } from '@plumbus/core/errors';
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js';
import {
  assertUniqueMcpToolNames,
  declaresMcpIdempotencyKeyField,
  hasMcpIdempotencyArgument,
  isMcpEligible,
  MCP_IDEMPOTENCY_KEY_ARGUMENT,
  MCP_IDEMPOTENCY_META_KEY,
  type McpValidationIssue,
  resolveMcpToolCapability,
  toMcpValidationIssues,
} from '@plumbus/core/mcp';
import {
  buildServerInfo,
  resolveMcpServerInstructions,
  staticInstructions,
  validateMcpServerIdentity,
} from './server-identity.js';
import {
  abandonSessionBindings,
  configureTaskSessionBindingsForTests,
  dropTaskBinding,
  getTaskSessionBindingStats,
  isTaskVisibleToSession,
  markTaskCreated,
  markTaskDelivered,
  markTaskTerminal,
  releaseSessionBindings,
  reserveTaskBinding,
  sessionCapacityMessage,
} from './tasks/session-binding.js';
import {
  clearSessionBinding,
  createTask,
  findLiveTaskIds,
  getByIdScoped,
  isTerminalTaskStatus,
  type McpTaskRow,
  markStatus,
  recordProgress,
} from './tasks/task-store.js';
import { anonymousAuthContext, buildManifestFor, isToolAvailableFor } from './tool-visibility.js';
import type { McpServerConfig } from './types.js';

const PACKAGE_VERSION: string = (() => {
  try {
    const requireFromHere = createRequire(import.meta.url);
    const pkg = requireFromHere('../package.json') as { version?: string };
    return pkg.version ?? '0.0.0';
  } catch {
    return '0.0.0';
  }
})();

/**
 * Maps active taskId → its AbortController for cooperative cancellation.
 *
 * Known limitation: module-scope shared across every `createMcpServer(...)`
 * instance in the process. Acceptable for the single-process / pinned-LB
 * topology that is currently the only supported deployment. Multi-instance
 * servers must add a per-`Server` registry (passed via closure or attached
 * to the Server object) — tracked as a follow-up; do NOT change in this plan.
 */
const taskAbortRegistry = new Map<string, AbortController>();

export { MAX_LIVE_TASKS_PER_SESSION } from './tasks/session-binding.js';

/** @internal Test hook: lower the per-session task cap (`undefined` restores the default). */
export function setMcpMaxLiveTasksPerSessionForTests(value: number | undefined): void {
  configureTaskSessionBindingsForTests({ maxPerSession: value });
}

/**
 * Durable session binding written on the task row when
 * `McpServerConfig.durableTaskSessionBinding` is on: `sha256:<hex>` of the Streamable HTTP
 * `mcp-session-id` that created the task, or `undefined` for callers without a session
 * (stdio, in-memory, stateless HTTP). Hashed so a reader of the `McpTask` table cannot use
 * the stored value as a session id.
 */
export function mcpSessionBinding(sessionId: string | undefined): string | undefined {
  if (!sessionId) return undefined;
  return `sha256:${createHash('sha256').update(sessionId, 'utf8').digest('hex')}`;
}

/**
 * Durable mode: whether the calling session may see a task row. Reads only the row, so it
 * holds on every replica. A row without a binding (no session, released, or created before
 * the column existed) keeps the user + tenant check alone.
 */
export function isTaskAccessibleFromSession(
  row: Pick<McpTaskRow, 'sessionBinding'>,
  sessionId: string | undefined,
  precomputedBindingBuf?: Buffer,
): boolean {
  const bound = row.sessionBinding;
  if (bound === null || bound === undefined) return true;
  let b = precomputedBindingBuf;
  if (b === undefined) {
    const mine = mcpSessionBinding(sessionId);
    if (mine === undefined) return false;
    b = Buffer.from(mine, 'utf8');
  }
  const a = Buffer.from(bound, 'utf8');
  return a.length === b.length && timingSafeEqual(a, b);
}

/** Whether `sessionId` may see `row` under the binding mode of `config`. */
function isRowVisibleToSession(
  config: Pick<McpServerConfig, 'durableTaskSessionBinding'>,
  row: McpTaskRow,
  sessionId: string | undefined,
  precomputedBindingBuf?: Buffer,
): boolean {
  return config.durableTaskSessionBinding === true
    ? isTaskAccessibleFromSession(row, sessionId, precomputedBindingBuf)
    : isTaskVisibleToSession(row.id, sessionId);
}

/**
 * A stateful HTTP session ended. `forced` (capacity eviction caused by a sibling session of
 * the same user + tenant): its tasks stay hidden from every other session for `retentionMs`
 * (default 24 h; `0` releases them at once, as before 0.7.4). Otherwise (client `DELETE`,
 * idle timeout, shutdown, eviction caused by another principal) they fall back to the
 * user + tenant check so a reconnecting client can still collect results; in durable mode
 * the row bindings are cleared (best effort, needs the session's principal).
 */
export function releaseMcpSessionTasks(
  sessionId: string,
  options: {
    forced?: boolean;
    retentionMs?: number;
    config?: McpServerConfig;
    auth?: AuthContext;
  } = {},
): void {
  if (options.forced && options.retentionMs !== 0) {
    abandonSessionBindings(sessionId, options.retentionMs);
    return;
  }
  releaseSessionBindings(sessionId);
  const { config, auth } = options;
  const binding = mcpSessionBinding(sessionId);
  if (config?.durableTaskSessionBinding !== true || !auth?.userId || binding === undefined) return;
  const userId = auth.userId;
  void (async () => {
    const { deps, release } = await resolveDependenciesFor(config, auth, {
      bypassTenantScope: !auth.tenantId,
    });
    try {
      const ctx = createExecutionContext(deps);
      await clearSessionBinding(ctx, userId, binding);
    } finally {
      release();
    }
  })().catch(() => {
    /* best effort: the tasks stay bound to the ended session (fail closed) */
  });
}

/** @internal Snapshot of in-memory task registries for lifecycle/leak testing. */
export function getMcpTaskRegistryStats(): {
  activeAbortControllers: number;
  boundTasks: number;
  trackedSessions: number;
} {
  return { activeAbortControllers: taskAbortRegistry.size, ...getTaskSessionBindingStats() };
}

/**
 * Default ceiling on array elements + object members in one `tools/call`
 * `arguments` payload (GHSA-46jr-4wx8-v453). Far above anything a model can
 * emit in a single tool call; stops pathological payloads before validation.
 */
export const DEFAULT_MAX_TOOL_INPUT_ELEMENTS = 100_000;

/** `McpServerConfig.maxLiveTasksPerSession`: a positive integer or `Infinity`; `undefined` = default. */
function resolveMaxLiveTasksPerSession(value: number | undefined): number | undefined {
  if (value === undefined) return undefined;
  if (value === Number.POSITIVE_INFINITY || (Number.isSafeInteger(value) && value >= 1)) {
    return value;
  }
  throw new RangeError(
    `maxLiveTasksPerSession must be a positive integer or Infinity, got ${String(value)}`,
  );
}

function resolveMaxToolInputElements(value: number | undefined): number | undefined {
  if (value === undefined) return DEFAULT_MAX_TOOL_INPUT_ELEMENTS;
  if (value === Number.POSITIVE_INFINITY) return undefined;
  if (typeof value !== 'number' || Number.isNaN(value) || value < 1) {
    throw new RangeError(
      `maxToolInputElements must be a number of at least 1, or Infinity, got ${String(value)}`,
    );
  }
  return value;
}

/** Counts array elements and object members, stopping once the total passes `max`. */
function countToolInputElements(value: unknown, max: number): number {
  let count = 0;
  const stack: unknown[] = [value];
  while (stack.length > 0) {
    const node = stack.pop();
    if (node === null || typeof node !== 'object') continue;
    const children = Array.isArray(node) ? node : Object.values(node as Record<string, unknown>);
    for (const child of children) {
      if (++count > max) return count;
      if (child !== null && typeof child === 'object') stack.push(child);
    }
  }
  return count;
}

/** Default in-memory store per config object, so every HTTP session of one server shares it. */
const defaultIdempotencyStores = new WeakMap<McpServerConfig, IdempotencyStore>();

function resolveIdempotencyStore(config: McpServerConfig): IdempotencyStore {
  if (config.idempotencyStore) return config.idempotencyStore;
  let store = defaultIdempotencyStores.get(config);
  if (!store) {
    store = createInMemoryIdempotencyStore();
    defaultIdempotencyStores.set(config, store);
  }
  return store;
}

/**
 * Pin the default idempotency store on `config`: returns `config` unchanged when it already
 * has a store, else a copy carrying the one in-memory store resolved for `config` (the same
 * store on every call with the same object). Transports that derive per-request configs
 * (stateless HTTP spreads a new config per request) call this at each derivation, so every
 * request shares one store (a retried key replays instead of running twice) while fields of
 * the caller's config object are still read live.
 */
export function withResolvedIdempotencyStore(config: McpServerConfig): McpServerConfig {
  if (config.idempotencyStore) return config;
  return { ...config, idempotencyStore: resolveIdempotencyStore(config) };
}

let inMemoryIdempotencyProductionWarned = false;

/** @internal Test hook: reset the one-time in-memory idempotency production warning. */
export function resetMcpIdempotencyWarningForTests(): void {
  inMemoryIdempotencyProductionWarned = false;
}

function isProductionEnvironment(): boolean {
  return (process.env.PLUMBUS_ENV || process.env.NODE_ENV) === 'production';
}

/**
 * Startup checks for tools whose capability declares an idempotency policy: refuse a tool
 * whose input already has an `idempotencyKey` field (it would collide with the injected
 * argument), refuse a store that cannot commit with a capability that demands it
 * (`idempotency.commit: 'transactional'`), and warn once in production when their store is in
 * memory.
 */
function checkIdempotentTools(config: McpServerConfig): void {
  const idempotentTools = config.registry
    .getAll()
    .filter((cap) => isMcpEligible(cap) && hasMcpIdempotencyArgument(cap));
  for (const cap of idempotentTools) {
    if (declaresMcpIdempotencyKeyField(cap)) {
      throw new IdempotencyConfigError(
        `MCP tool "${getCanonicalCapabilityName(cap)}" declares an input field "${MCP_IDEMPOTENCY_KEY_ARGUMENT}", which is reserved for the idempotency key argument injected into tools with an idempotency policy. Rename the field.`,
        { capability: getCanonicalCapabilityName(cap), field: MCP_IDEMPOTENCY_KEY_ARGUMENT },
      );
    }
  }
  assertTransactionalIdempotency(idempotentTools, config.idempotencyStore);
  if (
    idempotentTools.length > 0 &&
    !inMemoryIdempotencyProductionWarned &&
    isProductionEnvironment() &&
    (config.idempotencyStore === undefined || isInMemoryIdempotencyStore(config.idempotencyStore))
  ) {
    inMemoryIdempotencyProductionWarned = true;
    console.warn(
      `[plumbus:mcp] Idempotent tools (${idempotentTools
        .map((cap) => getCanonicalCapabilityName(cap))
        .join(
          ', ',
        )}) use an in-memory idempotency store in production. Records are process-local and lost on restart, so a retried call can run twice across restarts or instances. Pass a durable shared store: McpServerConfig.idempotencyStore = createPostgresIdempotencyStore(db).`,
    );
  }
}

type ToolErrorResult = { content: Array<{ type: 'text'; text: string }>; isError: true };

function toolValidationError(ctx: ExecutionContext, message: string): ToolErrorResult {
  return {
    content: [
      {
        type: 'text',
        text: JSON.stringify(errorToHttpResponse(ctx.errors.validation(message)).body.error),
      },
    ],
    isError: true,
  };
}

/**
 * Read the idempotency key of one call — `params._meta["dev.plumbus/idempotency-key"]`
 * first, else the injected `idempotencyKey` argument — and remove the argument so it is
 * never validated or hashed as capability input.
 */
function extractIdempotencyKey(
  meta: Record<string, unknown> | undefined,
  args: Record<string, unknown>,
  /** Refuse a call that carries two different keys instead of using the `_meta` one. */
  refuseMismatch: boolean,
):
  | { ok: true; key: string | undefined; args: Record<string, unknown> }
  | { ok: false; message: string } {
  const { [MCP_IDEMPOTENCY_KEY_ARGUMENT]: argKey, ...rest } = args;
  const metaKey = meta?.[MCP_IDEMPOTENCY_META_KEY];
  if (metaKey !== undefined && typeof metaKey !== 'string') {
    return { ok: false, message: `_meta["${MCP_IDEMPOTENCY_META_KEY}"] must be a string` };
  }
  if (argKey !== undefined && typeof argKey !== 'string') {
    return { ok: false, message: `${MCP_IDEMPOTENCY_KEY_ARGUMENT} must be a string` };
  }
  if (refuseMismatch && metaKey !== undefined && argKey !== undefined && metaKey !== argKey) {
    return {
      ok: false,
      message: `_meta["${MCP_IDEMPOTENCY_META_KEY}"] and ${MCP_IDEMPOTENCY_KEY_ARGUMENT} carry different keys; send one, or the same value in both`,
    };
  }
  const key = metaKey ?? argKey;
  return { ok: true, key: key === '' ? undefined : key, args: rest };
}

type TaskWire = ReturnType<typeof taskRowToWire>;

/** A claimed task idempotency key: settled once the task is created (or failed to start). */
interface TaskKeyClaim {
  complete(wire: TaskWire): Promise<void>;
  abort(): Promise<void>;
}

/**
 * Claim the idempotency key of a task-augmented `kind: 'job'` call. Task keys live in their
 * own namespace (`<capability>#mcp-task`) because the stored result is the task, not the
 * capability's output. A repeat with the same key and input gets the first task back (`replay`,
 * read fresh by the caller); another input under the key, a live claim elsewhere, or an
 * aborted in-flight claim is a failure. Claims are released on failure and stored on success
 * on a best-effort basis: the task already exists, so a store error is logged, not thrown.
 */
async function claimTaskIdempotencyKey(
  store: IdempotencyStore,
  cap: CapabilityContract,
  auth: AuthContext,
  key: string,
  input: unknown,
  ctx: ExecutionContext,
  /** The request's database, for a database idempotency store (as the core `/api` routes pass). */
  storeOptions: Pick<IdempotencyStoreOptions, 'database' | 'plane'>,
): Promise<
  | { kind: 'new'; claim: TaskKeyClaim }
  | { kind: 'replay'; wire: TaskWire }
  | {
      kind: 'failure';
      error:
        | IdempotencyConflictError
        | IdempotencyInProgressError
        | IdempotencyAbortedError
        | IdempotencyPayloadError;
    }
> {
  const capability = getCanonicalCapabilityName(cap);
  const principal = { userId: auth.userId, tenantId: auth.tenantId };
  const storeKey = buildIdempotencyStoreKey(`${capability}#mcp-task`, principal, key);
  let payloadHash: string;
  try {
    payloadHash = hashIdempotencyPayload(input);
  } catch (err) {
    if (err instanceof IdempotencyPayloadError) {
      return {
        kind: 'failure',
        error: new IdempotencyPayloadError(err.reason, { ...err.metadata, capability }),
      };
    }
    throw err;
  }
  const ttlMs = capabilityIdempotencyTtlMs(cap);
  const claim = await store.claim(storeKey, payloadHash, principal, {
    ...(ttlMs !== undefined ? { ttlMs } : {}),
    ...storeOptions,
    auth,
  });
  const replayed = (record: Pick<IdempotencyRecord, 'result'>) =>
    ({ kind: 'replay', wire: record.result as TaskWire }) as const;
  switch (claim.status) {
    case 'replay':
      return replayed(claim.record);
    case 'conflict':
      return { kind: 'failure', error: new IdempotencyConflictError(claim.reason, { capability }) };
    case 'in-progress':
      return {
        kind: 'failure',
        error: new IdempotencyInProgressError({
          capability,
          retryAfterSeconds: claim.retryAfterSeconds,
        }),
      };
    case 'in-flight':
      try {
        return replayed(await claim.wait);
      } catch {
        return { kind: 'failure', error: new IdempotencyAbortedError({ capability }) };
      }
    default: {
      const lease = {
        ...(claim.leaseToken !== undefined ? { leaseToken: claim.leaseToken } : {}),
        ...(claim.token !== undefined ? { claimToken: claim.token } : {}),
      };
      const warn = (action: string, err: unknown) =>
        ctx.logger.warn(`Could not ${action} an MCP task idempotency key`, {
          capability,
          reason: err instanceof Error ? err.message : String(err),
        });
      return {
        kind: 'new',
        claim: {
          complete: (wire) =>
            store
              .complete(storeKey, wire, { ...(ttlMs !== undefined ? { ttlMs } : {}), ...lease })
              .catch((err) => warn('store', err)),
          abort: () => store.abort(storeKey, lease).catch((err) => warn('release', err)),
        },
      };
    }
  }
}

export interface CreateMcpServerOptions {
  /** `serverInfo.name`; wins over `config.server.name` (kept for compatibility). */
  name?: string;
  /** `serverInfo.version`; wins over `config.server.version` (kept for compatibility). */
  version?: string;
  /**
   * Instructions already resolved for the caller; win over `config.server.instructions`.
   * Use {@link createMcpServerForCaller} to resolve a per-caller instructions function.
   */
  instructions?: string;
  /**
   * @internal Transports that already ran startup validation at registration time
   * (`registerMcpOnFastify`) skip repeating `assertUniqueMcpToolNames` and `checkIdempotentTools`
   * on every stateless request or session init.
   */
  skipStartupChecks?: boolean;
  /** @internal Pre-validated server identity to avoid re-running Zod validation per request. */
  validatedIdentity?: ReturnType<typeof validateMcpServerIdentity>;
}

/** Case-insensitive header lookup; returns first string match or undefined. */
function getHeaderValue(
  headers: Record<string, string | string[] | undefined> | undefined,
  name: string,
): string | undefined {
  if (!headers) return undefined;
  const target = name.toLowerCase();
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() !== target) continue;
    if (typeof value === 'string') return value;
    if (Array.isArray(value) && typeof value[0] === 'string') return value[0];
  }
  return undefined;
}

function capabilityResultToToolResponse(
  result: Awaited<ReturnType<typeof executeCapability>>,
  issues?: McpValidationIssue[],
  structuredOutput = false,
): {
  content: Array<{ type: 'text'; text: string }>;
  structuredContent?: Record<string, unknown>;
  isError?: boolean;
} {
  if (result.success) {
    const text = JSON.stringify(result.data);
    // Parsed back from the text, so both carry the same JSON value (dates as strings, …).
    const structured: unknown =
      structuredOutput && text !== undefined ? JSON.parse(text) : undefined;
    return {
      content: [{ type: 'text', text }],
      ...(structured !== null && typeof structured === 'object' && !Array.isArray(structured)
        ? { structuredContent: structured as Record<string, unknown> }
        : {}),
    };
  }
  const body = errorToHttpResponse(result.error).body.error;
  return {
    content: [{ type: 'text', text: JSON.stringify(issues ? { ...body, issues } : body) }],
    isError: true,
  };
}

/**
 * Field-level issues (path + Zod code only) when `args` fail the tool's input schema.
 * Computed from the input alone, so a validation error raised inside a handler never
 * exposes its own schema's issues.
 */
function inputValidationIssues(
  cap: CapabilityContract,
  args: Record<string, unknown>,
): McpValidationIssue[] | undefined {
  const parsed = cap.input.safeParse(args);
  return parsed.success ? undefined : toMcpValidationIssues(parsed.error.issues);
}

/**
 * Run `config.beforeToolCall` for one `tools/call` that is about to execute. Resolves to
 * `undefined` when the call may proceed, or to the tool error that refuses it. A refusal is
 * still reported to `onMcpToolCall` (status `'error'`, awaited like every other outcome so
 * its writes share the request's lease) and `onCapabilityError` (fire-and-forget, as on the
 * inline path). Must be called inside the try/finally that releases the request's
 * dependencies.
 */
async function runBeforeToolCall(
  config: McpServerConfig,
  cap: CapabilityContract,
  auth: AuthContext,
  ctx: ExecutionContext,
  task: boolean,
): Promise<ToolErrorResult | undefined> {
  const hook = config.beforeToolCall;
  if (!hook) return undefined;
  const capabilityName = getCanonicalCapabilityName(cap);
  const start = Date.now();
  try {
    await hook({
      capabilityName,
      domain: cap.domain,
      kind: cap.kind,
      userId: auth.userId,
      tenantId: auth.tenantId,
      sessionId: auth.sessionId,
      provider: auth.provider,
      task,
    });
    return undefined;
  } catch (err) {
    // A PlumbusError is the hook's deliberate refusal and maps like any capability error;
    // anything else is a fault whose message stays server-side.
    let error: ReturnType<ExecutionContext['errors']['internal']>;
    if (isPlumbusError(err)) {
      error = err;
    } else {
      const msg = err instanceof Error ? err.message : String(err);
      console.error(`[plumbus:mcp] beforeToolCall hook threw; ${capabilityName} refused: ${msg}`);
      error = ctx.errors.internal('beforeToolCall hook failed');
    }
    if (config.onMcpToolCall) {
      try {
        await config.onMcpToolCall({
          capabilityName,
          domain: cap.domain,
          durationMs: Date.now() - start,
          status: 'error',
          errorCode: error.code,
          userId: auth.userId,
          tenantId: auth.tenantId,
          sessionId: auth.sessionId,
          provider: auth.provider,
        });
      } catch (hookErr) {
        const msg = hookErr instanceof Error ? hookErr.message : String(hookErr);
        console.error(`[plumbus:mcp] onMcpToolCall hook threw: ${msg}`);
      }
    }
    if (config.onCapabilityError) {
      void (async () =>
        config.onCapabilityError?.({
          capabilityName,
          domain: cap.domain,
          errorCode: error.code,
          errorMessage: error.message,
          metadata: error.metadata,
          userId: auth.userId,
          tenantId: auth.tenantId,
        }))().catch(() => {
        /* fire-and-forget */
      });
    }
    return capabilityResultToToolResponse({ success: false, error }) as ToolErrorResult;
  }
}

function toolNotFound(): { content: Array<{ type: 'text'; text: string }>; isError: true } {
  return {
    content: [
      { type: 'text', text: JSON.stringify({ code: 'not_found', message: 'Tool not found' }) },
    ],
    isError: true,
  };
}

type McpExtra = {
  signal?: AbortSignal;
  sessionId?: string;
  authInfo?: AuthInfo;
  requestInfo?: McpRequestInfo;
};

/**
 * Authenticate the caller of one MCP request: the HTTP Authorization header (or SDK
 * `authInfo`), else whatever the adapter resolves without a header (stdio env token).
 * Unauthenticated callers get an anonymous context.
 */
async function resolveAuthContext(config: McpServerConfig, extra: McpExtra): Promise<AuthContext> {
  const headerValue = getHeaderValue(extra.requestInfo?.headers, 'authorization');
  const rawToken = extra.authInfo?.token ?? headerValue;
  const authHeader = rawToken && !rawToken.startsWith('Bearer ') ? `Bearer ${rawToken}` : rawToken;
  const auth = await config.authAdapter.authenticate(authHeader);
  return auth ?? anonymousAuthContext();
}

/**
 * Resolve execution dependencies for one principal: uses async `resolveDependencies` when
 * configured, otherwise synchronous `createDependencies`. The returned `authContext` is
 * `deps.auth` (carrying any roles, scopes, or tenant bound during resolution) and `release`
 * is idempotent.
 */
async function resolveDependenciesFor(
  config: Pick<McpServerConfig, 'createDependencies' | 'resolveDependencies' | 'db'>,
  auth: AuthContext,
  options?: { bypassTenantScope?: boolean },
): Promise<{
  deps: ContextDependencies;
  authContext: AuthContext;
  db: PostgresJsDatabase;
  release: () => void;
}> {
  if (config.resolveDependencies) {
    const resolved = await config.resolveDependencies(auth, options);
    let released = false;
    const release = (): void => {
      if (released) return;
      released = true;
      resolved.release?.();
    };
    return {
      deps: resolved.dependencies,
      authContext: resolved.dependencies.auth ?? auth,
      db: resolved.db,
      release,
    };
  }
  const deps = config.createDependencies(auth, options);
  return { deps, authContext: deps.auth ?? auth, db: config.db, release: () => {} };
}

/**
 * Authenticate the request and assemble the context dependencies for it, without
 * yet building the context. Callers that know about per-invocation attachments —
 * a cancellation signal, a progress reporter — add them to `deps` and build the
 * context once, since a finished context is sealed.
 */
async function resolveDeps(
  config: McpServerConfig,
  extra: McpExtra,
  options: { bypassTenantScope?: boolean; taskAccess?: boolean } = {},
): Promise<{
  deps: ContextDependencies;
  authContext: AuthContext;
  db: PostgresJsDatabase;
  release: () => void;
}> {
  const rawAuth = await resolveAuthContext(config, extra);
  if (options.taskAccess && !rawAuth.userId)
    throw new McpError(ErrorCode.InvalidRequest, 'task.unauthorized');
  const { deps, authContext, db, release } = await resolveDependenciesFor(config, rawAuth, {
    bypassTenantScope: options.bypassTenantScope ?? (options.taskAccess && !rawAuth.tenantId),
  });
  const userAgent = getHeaderValue(extra.requestInfo?.headers, 'user-agent');
  if (userAgent !== undefined) deps.request = { userAgent };
  return { deps, authContext, db, release };
}

async function resolveCtx(
  config: McpServerConfig,
  extra: McpExtra,
  options: { bypassTenantScope?: boolean; taskAccess?: boolean } = {},
): Promise<{
  ctx: ExecutionContext;
  authContext: AuthContext;
  db: PostgresJsDatabase;
  release: () => void;
}> {
  const { deps, authContext, db, release } = await resolveDeps(config, extra, options);
  return { ctx: createExecutionContext(deps), authContext, db, release };
}

function taskRowToWire(task: McpTaskRow): {
  taskId: string;
  status: McpTaskRow['status'];
  statusMessage?: string;
  createdAt: string;
  lastUpdatedAt: string;
  ttl: number | null;
} {
  return {
    taskId: task.id,
    status: task.status,
    statusMessage: task.statusMessage,
    createdAt: task.createdAt.toISOString(),
    lastUpdatedAt: task.updatedAt.toISOString(),
    ttl: task.ttlMs ?? null,
  };
}

/** Load a task the calling session may see; tasks bound to another session read as missing. */
async function getVisibleTask(
  config: McpServerConfig,
  ctx: ExecutionContext,
  taskId: string,
  extra: McpExtra,
): Promise<McpTaskRow> {
  // In-memory mode checks the binding before reading the row (no row read for a hidden task).
  if (
    config.durableTaskSessionBinding !== true &&
    !isTaskVisibleToSession(taskId, extra.sessionId)
  ) {
    throw new McpError(ErrorCode.InvalidRequest, 'task.not_found');
  }
  const task = await getByIdScoped(ctx, taskId);
  if (!task || !isRowVisibleToSession(config, task, extra.sessionId)) {
    throw new McpError(ErrorCode.InvalidRequest, 'task.not_found');
  }
  return task;
}

function assertTaskOwnership(task: McpTaskRow, auth: AuthContext): void {
  if (
    task.userId !== auth.userId ||
    (task.tenantId ?? undefined) !== (auth.tenantId ?? undefined)
  ) {
    throw new McpError(ErrorCode.InvalidRequest, 'task.forbidden: task belongs to another user');
  }
}

/**
 * Create an MCP server for one caller: resolves `config.server.instructions` with
 * `auth` (a throwing hook sends no instructions), then calls {@link createMcpServer}.
 * The HTTP transport calls it per session (stateful) or per request (stateless) with the
 * authenticated principal, and `startStdioServer({ config })` with the env-token one.
 */
export async function createMcpServerForCaller(
  config: McpServerConfig,
  auth: AuthContext,
  options: CreateMcpServerOptions = {},
): Promise<Server> {
  const identity = options.validatedIdentity ?? validateMcpServerIdentity(config.server);
  const instructions = options.instructions ?? (await resolveMcpServerInstructions(identity, auth));
  return createMcpServer(config, {
    ...options,
    validatedIdentity: identity,
    ...(instructions !== undefined && { instructions }),
  });
}

/**
 * The principal of a connection without request headers (stdio, in-memory): whatever the
 * auth adapter resolves without a header (e.g. `PLUMBUS_MCP_TOKEN`), else anonymous.
 */
export async function resolveConnectionPrincipal(config: McpServerConfig): Promise<AuthContext> {
  try {
    const auth = (await config.authAdapter.authenticate(undefined)) ?? anonymousAuthContext();
    if (!config.resolveDependencies) return auth;
    const { authContext, release } = await resolveDependenciesFor(config, auth);
    try {
      return authContext;
    } finally {
      release();
    }
  } catch {
    return anonymousAuthContext();
  }
}

/**
 * Create an MCP server that lists and invokes MCP-exposed capabilities. Sends
 * `config.server` as its identity; a per-caller instructions function is resolved only
 * by {@link createMcpServerForCaller} (and the transports, which use it).
 */
export function createMcpServer(
  config: McpServerConfig,
  options: CreateMcpServerOptions = {},
): Server {
  const maxToolInputElements = resolveMaxToolInputElements(config.maxToolInputElements);
  const maxLiveTasksPerSession = resolveMaxLiveTasksPerSession(config.maxLiveTasksPerSession);
  const identity = options.validatedIdentity ?? validateMcpServerIdentity(config.server);
  if (options.skipStartupChecks !== true) {
    assertUniqueMcpToolNames(config.registry.getAll());
    checkIdempotentTools(config);
  }
  const idempotencyStore = resolveIdempotencyStore(config);
  const instructions = options.instructions ?? staticInstructions(identity);
  const server = new Server(
    buildServerInfo(identity, options, { name: 'plumbus-mcp', version: PACKAGE_VERSION }),
    {
      ...(instructions !== undefined && { instructions }),
      capabilities: {
        tools: { listChanged: false },
        tasks: {
          list: {},
          cancel: {},
          requests: { tools: { call: {} } },
        },
      },
    },
  );

  const durableBinding = config.durableTaskSessionBinding === true;

  // Each caller gets its own list: only tools its access policy allows and that
  // `isToolAvailable` keeps. Calls are rechecked on `tools/call` regardless.
  server.setRequestHandler(ListToolsRequestSchema, async (_request, extra) => {
    const rawAuth = await resolveAuthContext(config, extra as McpExtra);
    let authContext = rawAuth;
    let release = () => {};
    if (config.resolveDependencies) {
      try {
        const resolved = await resolveDependenciesFor(config, rawAuth);
        authContext = resolved.authContext;
        release = resolved.release;
      } catch (err) {
        const message = isPlumbusError(err)
          ? `${err.code}: ${err.message}`
          : 'An internal error occurred';
        throw new McpError(ErrorCode.InvalidRequest, message);
      }
    }
    try {
      const manifest = await buildManifestFor(config, authContext);
      return {
        tools: manifest.tools.map((tool) => ({
          name: tool.name,
          ...(tool.title !== undefined && { title: tool.title }),
          description: tool.description,
          inputSchema: tool.inputSchema,
          ...(tool.outputSchema !== undefined && { outputSchema: tool.outputSchema }),
          annotations: tool.annotations,
        })),
      };
    } finally {
      release();
    }
  });

  server.setRequestHandler(CallToolRequestSchema, async (request, extra) => {
    const toolName = request.params.name;
    // Public `mcp.name` or canonical name; everything below runs under the canonical name.
    // Same eligibility rule as tools/list and the manifest: an unlisted tool is uncallable.
    const cap = resolveMcpToolCapability(config.registry, toolName);
    if (!cap) return toolNotFound();

    const bypassTenantScope = cap.access?.tenantScoped === false;
    let deps: ContextDependencies;
    let authContext: AuthContext;
    let resolvedDb: PostgresJsDatabase;
    let releaseDeps: () => void;
    try {
      const resolved = await resolveDeps(config, extra as McpExtra, { bypassTenantScope });
      deps = resolved.deps;
      authContext = resolved.authContext;
      resolvedDb = resolved.db;
      releaseDeps = resolved.release;
    } catch (err) {
      if (isPlumbusError(err)) {
        return capabilityResultToToolResponse({ success: false, error: err });
      }
      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify({ code: 'internal', message: 'An internal error occurred' }),
          },
        ],
        isError: true,
      };
    }

    try {
      const ctx = createExecutionContext(deps);
      // A tool the caller cannot see answers exactly like a missing one, before anything reads
      // its arguments: no validation issues, no size error, no `forbidden`, so its input fields
      // and its existence stay hidden.
      if (
        !evaluateAccess(cap.access, authContext).allowed ||
        !(await isToolAvailableFor(config, cap, authContext))
      ) {
        return toolNotFound();
      }

      if (
        maxToolInputElements !== undefined &&
        countToolInputElements(request.params.arguments, maxToolInputElements) >
          maxToolInputElements
      ) {
        throw new McpError(
          ErrorCode.InvalidParams,
          `Invalid arguments for tool ${toolName}: arguments contain more than the maximum of ${maxToolInputElements} elements`,
        );
      }
      const meta = request.params._meta as
        | ({ taskMetadata?: unknown; progressToken?: string | number } & Record<string, unknown>)
        | undefined;
      const taskMetadata = meta?.taskMetadata;
      const progressToken = meta?.progressToken;

      // ── Idempotency key (tools whose capability declares a policy) ──
      let args: Record<string, unknown> = request.params.arguments ?? {};
      let idempotencyKey: string | undefined;
      if (cap.idempotency !== undefined) {
        const extracted = extractIdempotencyKey(meta, args, requiresTransactionalIdempotency(cap));
        if (!extracted.ok) return toolValidationError(ctx, extracted.message);
        args = extracted.args;
        idempotencyKey = extracted.key;
        if (cap.idempotency.mode === 'required' && idempotencyKey === undefined) {
          return toolValidationError(
            ctx,
            `Tool ${toolName} requires an idempotency key: send a unique "${MCP_IDEMPOTENCY_KEY_ARGUMENT}" argument per operation and reuse it on retry`,
          );
        }
      }

      // ── Task-augmented path: kind:'job' + opt-in via taskMetadata ──
      if (cap.kind === 'job' && taskMetadata !== undefined) {
        if (!authContext.userId) {
          return {
            content: [
              {
                type: 'text',
                text: JSON.stringify({
                  code: 'unauthorized',
                  message: 'Tasks require an authenticated user',
                }),
              },
            ],
            isError: true,
          };
        }
        // Access was checked above (a denied caller got `not_found`); only the input remains.
        const parsedInput = safeParseBounded(cap.input, args);
        if (!parsedInput.success) {
          const body = errorToHttpResponse(ctx.errors.validation('Invalid input')).body.error;
          const issues = toMcpValidationIssues(parsedInput.error.issues);
          return {
            content: [{ type: 'text' as const, text: JSON.stringify({ ...body, issues }) }],
            isError: true,
          };
        }
        // Fail-closed pre-execution hook, task path. Placed after the checks that refuse a task
        // without running anything (no user, invalid input) and before the first side effect:
        // no task dependencies resolved, no idempotency key claimed, no session binding
        // reserved, no task row created, no job queued. A refusal therefore leaves nothing to
        // undo. Runs under the request's own dependency lease (released by the outer finally).
        const refusedTask = await runBeforeToolCall(
          config,
          cap as CapabilityContract,
          authContext,
          ctx,
          true,
        );
        if (refusedTask) return refusedTask;
        // Task storage is always owner/tenant scoped, independent of the tool's data bypass.
        const taskResolved = await resolveDependenciesFor(config, authContext, {
          bypassTenantScope: !authContext.tenantId,
        });
        let taskDepsTransferred = false;
        try {
          const taskCtx = createExecutionContext(taskResolved.deps);
          // Queued tasks answer as tool content, in-process tasks as a `task` result.
          const taskAnswer = (wire: TaskWire) =>
            config.jobQueue
              ? { content: [{ type: 'text' as const, text: JSON.stringify(wire) }] }
              : {
                  task: {
                    taskId: wire.taskId,
                    status: wire.status,
                    createdAt: wire.createdAt,
                    lastUpdatedAt: wire.lastUpdatedAt,
                    ttl: wire.ttl,
                  },
                };
          // A keyed call creates its task once: a retry with the same key gets that task back
          // (with its current status) instead of starting the job again.
          let keyClaim: TaskKeyClaim | undefined;
          if (idempotencyKey !== undefined) {
            const claimed = await claimTaskIdempotencyKey(
              idempotencyStore,
              cap as CapabilityContract,
              authContext,
              idempotencyKey,
              parsedInput.data,
              taskCtx,
              { database: resolvedDb, plane: resolvedDb === config.db ? 'spine' : 'tenant' },
            );
            if (claimed.kind === 'failure') {
              return capabilityResultToToolResponse({ success: false, error: claimed.error });
            }
            if (claimed.kind === 'replay') {
              const current = await getByIdScoped(taskCtx, claimed.wire.taskId);
              return taskAnswer(current ? taskRowToWire(current) : claimed.wire);
            }
            keyClaim = claimed.claim;
          }
          const taskId = crypto.randomUUID();
          const sessionId = (extra as McpExtra).sessionId;
          const sessionBinding = durableBinding ? mcpSessionBinding(sessionId) : undefined;
          // Bound (and counted against the session's cap) before the row exists, so concurrent
          // creations cannot overshoot it. Unfinished queued tasks are re-read by id at the cap.
          if (sessionId) {
            const userId = authContext.userId;
            const reserved = await reserveTaskBinding(
              sessionId,
              taskId,
              (ids) => findLiveTaskIds(taskCtx, userId, ids),
              maxLiveTasksPerSession,
            );
            if (!reserved) {
              await keyClaim?.abort();
              throw new McpError(
                ErrorCode.InvalidRequest,
                sessionCapacityMessage(maxLiveTasksPerSession),
              );
            }
          }
          let task: McpTaskRow;
          try {
            task = await createTask(taskCtx, {
              id: taskId,
              userId: authContext.userId,
              capabilityName: getCanonicalCapabilityName(cap),
              capabilityDomain: cap.domain,
              progressToken: progressToken !== undefined ? String(progressToken) : undefined,
              ...(sessionBinding !== undefined && { sessionBinding }),
            });
          } catch (err) {
            dropTaskBinding(taskId);
            await keyClaim?.abort();
            throw err;
          }
          markTaskCreated(taskId);

          if (config.jobQueue) {
            // A queued task finishes in a worker: it stays counted until its row is seen terminal.
            try {
              await dispatchQueuedJob({
                db: resolvedDb,
                jobQueue: config.jobQueue,
                capability: cap as CapabilityContract,
                input: parsedInput.data as Record<string, unknown>,
                auth: authContext,
                jobId: taskId,
                source: JobExecutionSource.Mcp,
                correlationId: taskId,
              });
              await keyClaim?.complete(taskRowToWire(task));
              return taskAnswer(taskRowToWire(task));
            } catch (err) {
              ctx.logger.error('MCP job dispatch failed', { error: err });
              await keyClaim?.abort();
              await markStatus(taskCtx, taskId, 'failed', {
                errorJson: {
                  code: 'dispatch_failed',
                  message: 'An internal error occurred',
                },
              }).catch(() => {});
              markTaskTerminal(taskId);
              return {
                content: [
                  {
                    type: 'text',
                    text: JSON.stringify({
                      code: 'dispatch_failed',
                      message: 'An internal error occurred',
                    }),
                  },
                ],
                isError: true,
              };
            }
          }

          let bgResolved: Awaited<ReturnType<typeof resolveDependenciesFor>>;
          try {
            bgResolved = await resolveDependenciesFor(config, authContext, {
              bypassTenantScope,
            });
          } catch (err) {
            await keyClaim?.abort();
            dropTaskBinding(taskId);
            await markStatus(taskCtx, taskId, 'failed', {
              errorJson: {
                code: 'internal',
                message: 'An internal error occurred',
              },
            }).catch(() => {});
            markTaskTerminal(taskId);
            throw err;
          }
          const abortController = new AbortController();
          taskAbortRegistry.set(taskId, abortController);
          const bgProgress: NonNullable<ContextDependencies['progress']> = {
            report: (opts) => {
              void recordProgress(taskCtx, taskId, opts).catch(() => {});
              if (progressToken !== undefined) {
                void server
                  .notification({
                    method: 'notifications/progress',
                    params: {
                      progressToken,
                      progress: opts.progress,
                      total: opts.total,
                      message: opts.message,
                    },
                  })
                  .catch(() => {});
              }
            },
          };
          const bgCtx = createExecutionContext({
            ...bgResolved.deps,
            signal: abortController.signal,
            progress: bgProgress,
          });

          taskDepsTransferred = true;
          const taskStart = Date.now();
          void (async () => {
            let finalStatus: 'success' | 'error' = 'success';
            let finalErrorCode: string | undefined;
            try {
              const result = await executeCapability(cap as CapabilityContract, bgCtx, args);
              if (abortController.signal.aborted) {
                finalStatus = 'error';
                finalErrorCode = 'cancelled';
                return;
              }
              if (result.success) {
                await markStatus(taskCtx, taskId, 'completed', { payloadJson: result.data });
              } else {
                finalStatus = 'error';
                finalErrorCode = result.error.code;
                await markStatus(taskCtx, taskId, 'failed', {
                  errorJson: errorToHttpResponse(result.error).body.error,
                });
              }
            } catch (err) {
              ctx.logger.error('MCP task failed', { error: err });
              finalStatus = 'error';
              finalErrorCode = 'internal';
              try {
                await markStatus(taskCtx, taskId, 'failed', {
                  errorJson: {
                    code: 'internal',
                    message: 'An internal error occurred',
                  },
                });
              } catch {
                /* swallow — best-effort */
              }
            } finally {
              taskAbortRegistry.delete(taskId);
              markTaskTerminal(taskId);
              if (config.onMcpToolCall) {
                try {
                  await config.onMcpToolCall({
                    capabilityName: getCanonicalCapabilityName(cap),
                    domain: cap.domain,
                    durationMs: Date.now() - taskStart,
                    status: finalStatus,
                    errorCode: finalErrorCode,
                    userId: authContext.userId,
                    tenantId: authContext.tenantId,
                    sessionId: authContext.sessionId,
                    provider: authContext.provider,
                  });
                } catch (err) {
                  const msg = err instanceof Error ? err.message : String(err);
                  console.error(`[plumbus:mcp] onMcpToolCall hook threw (task path): ${msg}`);
                }
              }
              try {
                const finalTask = await getByIdScoped(taskCtx, taskId);
                if (finalTask) {
                  await server
                    .notification({
                      method: 'notifications/tasks/status',
                      params: taskRowToWire(finalTask),
                    })
                    .catch(() => {});
                }
              } catch {
                /* best-effort notification */
              } finally {
                bgResolved.release();
                taskResolved.release();
              }
            }
          })();

          await keyClaim?.complete(taskRowToWire(task));
          return taskAnswer(taskRowToWire(task));
        } finally {
          if (!taskDepsTransferred) taskResolved.release();
        }
      }

      // ── Inline (synchronous) path: unchanged behavior + onMcpToolCall hook ──
      // Fail-closed pre-execution hook, inline path: before `executeCapability` /
      // `executeIdempotent`, and before the request timeout is armed so the hook's own work
      // does not eat the capability's time budget.
      const refused = await runBeforeToolCall(
        config,
        cap as CapabilityContract,
        authContext,
        ctx,
        false,
      );
      if (refused) return refused;
      let timeoutId: ReturnType<typeof setTimeout> | undefined;
      const signals: AbortSignal[] = [];
      if ((extra as McpExtra).signal) signals.push((extra as McpExtra).signal as AbortSignal);
      if (config.requestTimeoutMs && config.requestTimeoutMs > 0) {
        const timeoutController = new AbortController();
        timeoutId = setTimeout(() => timeoutController.abort(), config.requestTimeoutMs);
        signals.push(timeoutController.signal);
      }
      const signal =
        signals.length === 0
          ? undefined
          : signals.length === 1
            ? signals[0]
            : AbortSignal.any(signals);
      // Built here, not before the branch: the timeout is armed only for inline
      // calls and only once authentication has finished, and the context carries
      // the resulting signal from birth.
      const inlineCtx = signal === undefined ? ctx : createExecutionContext({ ...deps, signal });

      const start = Date.now();
      try {
        const result =
          idempotencyKey !== undefined
            ? await executeIdempotent(cap as CapabilityContract, inlineCtx, args, {
                key: idempotencyKey,
                store: idempotencyStore,
                // The request's database, as the core `/api` routes pass it: a database
                // idempotency store keeps the key there (it refuses a claim without one).
                storeOptions: {
                  database: resolvedDb,
                  plane: resolvedDb === config.db ? 'spine' : 'tenant',
                },
              })
            : await executeCapability(cap as CapabilityContract, inlineCtx, args);
        const durationMs = Date.now() - start;

        if (config.onMcpToolCall) {
          try {
            await config.onMcpToolCall({
              capabilityName: getCanonicalCapabilityName(cap),
              domain: cap.domain,
              durationMs,
              status: result.success ? 'success' : 'error',
              errorCode: result.success ? undefined : result.error.code,
              userId: inlineCtx.auth.userId,
              tenantId: inlineCtx.auth.tenantId,
              sessionId: inlineCtx.auth.sessionId,
              provider: inlineCtx.auth.provider,
            });
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            console.error(`[plumbus:mcp] onMcpToolCall hook threw: ${msg}`);
          }
        }

        if (!result.success && config.onCapabilityError) {
          void (async () =>
            config.onCapabilityError?.({
              capabilityName: getCanonicalCapabilityName(cap),
              domain: cap.domain,
              errorCode: result.error.code,
              errorMessage: result.error.message,
              metadata: result.error.metadata,
              userId: inlineCtx.auth.userId,
              tenantId: inlineCtx.auth.tenantId,
            }))().catch(() => {
            /* fire-and-forget */
          });
        }

        const issues =
          !result.success && result.error.code === 'validation'
            ? inputValidationIssues(cap, args)
            : undefined;
        return capabilityResultToToolResponse(result, issues, config.structuredOutput !== false);
      } finally {
        if (timeoutId !== undefined) clearTimeout(timeoutId);
      }
    } finally {
      releaseDeps();
    }
  });

  server.setRequestHandler(GetTaskRequestSchema, async (request, extra) => {
    const { ctx, authContext, release } = await resolveCtx(config, extra as McpExtra, {
      taskAccess: true,
    });
    try {
      const task = await getVisibleTask(config, ctx, request.params.taskId, extra as McpExtra);
      assertTaskOwnership(task, authContext);
      if (isTerminalTaskStatus(task.status)) {
        markTaskTerminal(task.id);
        // A failed or cancelled task's outcome is its status: delivered with this answer.
        if (task.status !== 'completed') markTaskDelivered(task.id);
      }
      return taskRowToWire(task);
    } finally {
      release();
    }
  });

  server.setRequestHandler(GetTaskPayloadRequestSchema, async (request, extra) => {
    const { ctx, authContext, release } = await resolveCtx(config, extra as McpExtra, {
      taskAccess: true,
    });
    try {
      const task = await getVisibleTask(config, ctx, request.params.taskId, extra as McpExtra);
      assertTaskOwnership(task, authContext);
      if (task.status !== 'completed') {
        throw new McpError(
          ErrorCode.InvalidRequest,
          `task.not_completed: status is ${task.status}`,
        );
      }
      markTaskTerminal(task.id);
      markTaskDelivered(task.id);
      return (task.payloadJson ?? {}) as Record<string, unknown>;
    } finally {
      release();
    }
  });

  server.setRequestHandler(CancelTaskRequestSchema, async (request, extra) => {
    const { ctx, authContext, release } = await resolveCtx(config, extra as McpExtra, {
      taskAccess: true,
    });
    try {
      const task = await getVisibleTask(config, ctx, request.params.taskId, extra as McpExtra);
      assertTaskOwnership(task, authContext);
      if (task.status === 'working') {
        await markStatus(ctx, task.id, 'cancelled');
        const controller = taskAbortRegistry.get(task.id);
        if (controller) {
          taskAbortRegistry.delete(task.id);
          controller.abort();
        }
        markTaskTerminal(task.id);
      }
      const updated = await getByIdScoped(ctx, request.params.taskId);
      return taskRowToWire(updated ?? task);
    } finally {
      release();
    }
  });

  server.setRequestHandler(ListTasksRequestSchema, async (_request, extra) => {
    const { ctx, authContext, release } = await resolveCtx(config, extra as McpExtra, {
      taskAccess: true,
    });
    try {
      const mcpTaskData = ctx.data as Record<
        string,
        { findMany: (q?: Record<string, unknown>, o?: { limit?: number }) => Promise<unknown[]> }
      >;
      const mcpTask = mcpTaskData.McpTask;
      if (!mcpTask) {
        throw new McpError(ErrorCode.InvalidRequest, 'McpTask entity not registered');
      }
      const sessionId = (extra as McpExtra).sessionId;
      const owner = { userId: authContext.userId, tenantId: authContext.tenantId ?? null };
      // Durable mode: the session's own rows may be crowded out of the principal's first page
      // by other sessions' rows, so read both pages concurrently and list own rows first.
      const sessionBinding = durableBinding ? mcpSessionBinding(sessionId) : undefined;
      const sessionBindingBuf =
        sessionBinding !== undefined ? Buffer.from(sessionBinding, 'utf8') : undefined;
      const [rows, own] = await Promise.all([
        mcpTask.findMany(owner, { limit: 100 }) as Promise<McpTaskRow[]>,
        sessionBinding !== undefined
          ? (mcpTask.findMany({ ...owner, sessionBinding }, { limit: 100 }) as Promise<
              McpTaskRow[]
            >)
          : Promise.resolve([] as McpTaskRow[]),
      ]);
      const seen = new Set<string>();
      const tasks: ReturnType<typeof taskRowToWire>[] = [];
      const expectedTenant = authContext.tenantId ?? undefined;
      for (const batch of [own, rows]) {
        for (const row of batch) {
          if (tasks.length >= 100) break;
          if (seen.has(row.id)) continue;
          seen.add(row.id);
          if ((row.tenantId ?? undefined) !== expectedTenant) continue;
          if (!isRowVisibleToSession(config, row, sessionId, sessionBindingBuf)) continue;
          tasks.push(taskRowToWire(row));
        }
        if (tasks.length >= 100) break;
      }
      return { tasks };
    } finally {
      release();
    }
  });

  return server;
}
