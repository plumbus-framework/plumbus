import type {
  AuthAdapter,
  AuthContext,
  CapabilityContract,
  CapabilityRegistry,
  ContextDependencies,
  EventQueue,
  IdempotencyStore,
} from '@plumbus/core';
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js';

/** One icon in the server's `serverInfo.icons` (MCP `Icon`). */
export interface McpServerIcon {
  /** URL or data URI of the icon. */
  src: string;
  /** MIME type, e.g. `image/png`. */
  mimeType?: string;
  /** Sizes the icon can be used at: `WxH` strings such as `48x48`, or `any`. */
  sizes?: string[];
}

/**
 * Per-caller server instructions: receives the authenticated caller (or an anonymous
 * context) and returns the instructions to send in `initialize`, or `undefined` for none.
 */
export type McpServerInstructions =
  | string
  | ((auth: AuthContext) => string | undefined | Promise<string | undefined>);

/**
 * Server identity sent in the `initialize` result on every transport (Streamable HTTP
 * stateless and stateful, stdio, `createTestMcpServer`). Validated when the server is
 * created; an invalid value throws a structured validation error.
 */
export interface McpServerIdentity {
  /** `serverInfo.name` (default `plumbus-mcp`). */
  name?: string;
  /** `serverInfo.version` (default: the `@plumbus/mcp` package version). */
  version?: string;
  /** `serverInfo.title`: human-readable display name. */
  title?: string;
  /** `serverInfo.websiteUrl`: absolute http(s) URL. */
  websiteUrl?: string;
  /** `serverInfo.icons`. */
  icons?: McpServerIcon[];
  /**
   * `instructions` for the model. A function is resolved per caller: per session in
   * stateful HTTP, per request in stateless HTTP, and with the env-token principal on
   * stdio. A function that throws (or returns a non-string) sends no instructions and
   * logs to stderr; `initialize` still succeeds.
   */
  instructions?: McpServerInstructions;
}

/**
 * Result of async per-request dependency resolution — structurally identical to
 * `ResolvedRequestDependencies` from `@plumbus/core` so `RouteGeneratorConfig.resolveDependencies`
 * can be passed directly into `McpServerConfig`.
 */
export interface ResolvedMcpDependencies {
  /** Dependencies for this request (including the resolved `auth` context). */
  dependencies: ContextDependencies;
  /** The database `dependencies` were wired against. */
  db: PostgresJsDatabase;
  /**
   * Called once when the request or handler finishes (succeeded, failed, or aborted):
   * gives back what the resolution holds, such as a data-plane lease.
   */
  release?: () => void;
}

/** Mirrors RouteGeneratorConfig (packages/plumbus-core/src/api/route-generator.ts). */
export interface McpServerConfig {
  registry: CapabilityRegistry;
  db: PostgresJsDatabase;
  authAdapter: AuthAdapter;
  createDependencies: (
    auth: AuthContext,
    options?: { bypassTenantScope?: boolean },
  ) => ContextDependencies;
  /**
   * Optional async alternative to `createDependencies`, mirroring
   * `RouteGeneratorConfig.resolveDependencies`. Used for every MCP request when present
   * and ignored when absent.
   *
   * The resolved `dependencies.auth` is used for `evaluateAccess`, `isToolAvailable`,
   * OAuth scope checks, `tools/list`, discovery, and per-caller `server.instructions`.
   * Throwing rejects the request (on HTTP, `PlumbusError` maps through
   * `errorToHttpResponse` and unknown errors return 500; in-process/stdio calls fail
   * closed with an MCP error).
   */
  resolveDependencies?: (
    auth: AuthContext,
    options?: { bypassTenantScope?: boolean },
  ) => Promise<ResolvedMcpDependencies>;
  onCapabilityError?: (info: {
    capabilityName: string;
    domain: string;
    errorCode: string;
    errorMessage: string;
    metadata?: Record<string, unknown>;
    userId?: string;
    tenantId?: string;
  }) => void | Promise<void>;
  /**
   * Optional per-request timeout (ms). If set and exceeded, ctx.signal aborts
   * and cooperative handlers (`ctx.ai.*`, fetch, etc.) cancel. Omit for no timeout.
   */
  requestTimeoutMs?: number;
  /**
   * Largest combined number of array elements and object members one `tools/call`
   * `arguments` payload may contain; larger payloads are refused with `InvalidParams`
   * before validation or execution. Default `100_000` (`DEFAULT_MAX_TOOL_INPUT_ELEMENTS`);
   * `Infinity` disables the check. Must be at least 1.
   */
  maxToolInputElements?: number;
  /**
   * Fail-closed pre-execution hook: the place to write an audit record that must exist for
   * every MCP tool call before the capability runs. Called on `tools/call` once
   * authentication, the access policy, `isToolAvailable` and the input-size check have
   * passed, and before anything executes — inline calls before `executeCapability` /
   * `executeIdempotent`, `kind: 'job'` task calls (after the task's input is validated)
   * before an idempotency key is claimed, a task row is created or a job is queued.
   *
   * Awaited inside the request's dependency lease, so database writes use the active lease.
   * If it throws or rejects, the capability does not run and the call is refused with an
   * MCP tool error: a thrown `PlumbusError` maps like any capability error (its code, and
   * the message rules of `errorToHttpResponse`); any other error becomes `internal` with a
   * generic message. `onMcpToolCall` (status `'error'`) and `onCapabilityError` still fire
   * for the refusal. Tool arguments are deliberately not passed.
   */
  beforeToolCall?: (info: McpBeforeToolCallInfo) => void | Promise<void>;
  /**
   * Optional per-tool-call observability hook (best-effort metrics). Fires after every
   * executeCapability, regardless of success/failure, and for calls refused by
   * `beforeToolCall` (status `'error'`). Awaited before per-request dependencies are
   * released so database writes run inside the active lease. Hook errors are logged to
   * stderr and never propagate to the MCP client, so a failed write here is lost and the
   * tool has already run: use `beforeToolCall` for records that must exist. Mirrors
   * `onAICostRecorded`.
   */
  onMcpToolCall?: (info: McpToolCallInfo) => void | Promise<void>;
  /**
   * When set, kind:job tasks with taskMetadata are dispatched to the shared jobs queue
   * instead of executing in-process. Requires a worker process to dequeue.
   */
  jobQueue?: EventQueue;
  /**
   * Optional per-caller availability check, applied after the access policy. Return
   * `false` to hide a tool from `tools/list` (and the authenticated discovery
   * document) and to refuse `tools/call` for it with the same `not_found` result an
   * unknown tool gets — including the task path for `kind: 'job'`. Use it to hide
   * tools whose backing service is down. `auth` is the caller, or an anonymous
   * context (`provider: 'anonymous'`, no `userId`) for unauthenticated callers.
   * A hook that throws counts as `false`.
   */
  isToolAvailable?: (cap: CapabilityContract, auth: AuthContext) => boolean | Promise<boolean>;
  /**
   * Store for idempotent tool calls (capabilities with an `idempotency` policy). The key comes
   * from `params._meta["dev.plumbus/idempotency-key"]`, else the injected `idempotencyKey`
   * argument. Default: an in-memory store shared by every session of this config (warns once
   * in production). Pass `createPostgresIdempotencyStore(db)` — the same store as
   * `registerApiRoutes` — so retries survive restarts and match across transports.
   */
  idempotencyStore?: IdempotencyStore;
  /**
   * Publish each tool's `outputSchema` (from the capability's `output`) in `tools/list`, and
   * return successful results as `structuredContent` next to the JSON text. Only tools whose
   * output is an object get them (MCP allows nothing else there), and `kind: 'job'` tools get
   * no schema because they can answer with a task. Default `true`. A
   * client that knows the schema validates every result against it; `false` sends only text.
   */
  structuredOutput?: boolean;
  /**
   * Store the stateful-HTTP session binding of each task on its row (`McpTask.sessionBinding`,
   * a SHA-256 of the session id) instead of in process memory, so a task created in one
   * session stays hidden from other sessions on **every replica** and across restarts.
   * Default `false`: the binding lives in process memory; existing deployments keep working
   * without migrating (generate and apply a migration to add the `['userId', 'status']`
   * composite index on `mcpTaskEntity`). Opt-in requires registering
   * `mcpTaskEntityWithSessionBinding` instead of `mcpTaskEntity` and applying the migration
   * that adds the nullable `sessionBinding` column and composite indexes.
   */
  durableTaskSessionBinding?: boolean;
  /**
   * Stateful HTTP only: most unfinished tasks one session may hold. At the cap, finished
   * tasks are released first; if every task is still running the new task is refused with
   * JSON-RPC `InvalidRequest` (`task.session_capacity: ...`). Default `1_000`
   * (`MAX_LIVE_TASKS_PER_SESSION`). Raise it (a positive integer, or `Infinity` for no cap)
   * when one session legitimately keeps more long-running tasks open; each held task costs
   * a small in-memory binding.
   */
  maxLiveTasksPerSession?: number;
  /**
   * Server identity and instructions sent in `initialize` on every transport. The
   * `name` / `version` passed in `createMcpServer(config, options)` win over these,
   * for compatibility.
   */
  server?: McpServerIdentity;
}

/** Payload passed to `McpServerConfig.beforeToolCall`. Never carries tool arguments. */
export interface McpBeforeToolCallInfo {
  /** Canonical capability name (`domain.name`), also when the tool was called by `mcp.name`. */
  capabilityName: string;
  domain: string;
  kind: CapabilityContract['kind'];
  userId?: string;
  tenantId?: string;
  /** ctx.auth.sessionId when present. */
  sessionId?: string;
  /** ctx.auth.provider — usually 'mcp' or 'anonymous'. */
  provider: string;
  /** `true` on the task path (`kind: 'job'` called with `_meta.taskMetadata`). */
  task: boolean;
}

export interface McpToolCallInfo {
  capabilityName: string;
  domain: string;
  durationMs: number;
  status: 'success' | 'error';
  errorCode?: string;
  userId?: string;
  tenantId?: string;
  /** ctx.auth.sessionId when present. */
  sessionId?: string;
  /** ctx.auth.provider — usually 'mcp' or 'anonymous'. */
  provider: string;
}
