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

/** Mirrors RouteGeneratorConfig (packages/plumbus-core/src/api/route-generator.ts). */
export interface McpServerConfig {
  registry: CapabilityRegistry;
  db: PostgresJsDatabase;
  authAdapter: AuthAdapter;
  createDependencies: (
    auth: AuthContext,
    options?: { bypassTenantScope?: boolean },
  ) => ContextDependencies;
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
   * Optional per-tool-call observability hook. Fires after every executeCapability,
   * regardless of success/failure. Fire-and-forget — hook errors are logged to
   * stderr and never propagate to the MCP client. Mirrors `onAICostRecorded`.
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
   * Server identity and instructions sent in `initialize` on every transport. The
   * `name` / `version` passed in `createMcpServer(config, options)` win over these,
   * for compatibility.
   */
  server?: McpServerIdentity;
}

export interface McpToolCallInfo {
  capabilityName: string;
  domain: string;
  durationMs: number;
  status: 'success' | 'error';
  errorCode?: string;
  userId?: string;
  tenantId?: string;
  /** ctx.auth.provider — usually 'mcp' or 'anonymous'. */
  provider: string;
}
