# Testing Guide

Plumbus provides a complete testing toolkit exported from `@plumbus/core/testing`. Every testing utility is designed to work with Vitest.

Core provides **Vitest 5.0.5** (5.0.4 before core 0.8.3) and its Vite dependency. Use Node 22.12+ on the 22.x line, Node 24.x, or Node 26+. See the [Vitest upgrade guide](../upgrading-vitest.md) for config and mock changes.

**Important**: Vitest, Vite, Zod, and Playwright are all provided by the framework. Consumer apps must **not** install them separately. Run tests with `plumbus test` — never `vitest run` or `npx vitest`.

From core 0.8.4, `chromium`, `firefox` and `webkit` from `@plumbus/core/testing` load Playwright on first use, not at import, so unit test files that import the entry without opening a browser start about 0.5 s faster.

## Framework repository resource limits

When developing this repository, `pnpm test` runs at most two package tasks at a
time and defaults each Vitest pool to two workers. Laya uses a
single worker and serial files because its tests launch Python fixtures and load
framework modules. This limits multiplied package/file parallelism on desktops.
All tests still run; only scheduling changes.

`pnpm test --concurrency=1` runs one package task at a time. Explicit Vitest worker
settings (`VITEST_MAX_WORKERS` or forwarded `--maxWorkers`) are preserved, as are
arguments forwarded after `--`. Removed `minWorkers`, thread/fork environment limits,
and `poolOptions` must be replaced when upgrading. These limits apply to the
framework checkout, not consumer applications' `plumbus test` command.

The default suite never starts Laya model inference or downloads weights. The
[local smoke example](../../examples/ai-decision-smoke/README.md) is opt-in and
stops servers it starts for a one-off run. Use its explicit `start`/`smoke`/`stop`
commands when a persistent test endpoint is needed.

### Memory & GC regression suite (`pnpm test:memory`)

Opt-in `*.memory.test.ts` suites run heap-growth soak and `FinalizationRegistry` garbage-collection assertions with `--expose-gc` via `pnpm test:memory` (excluded from the default `pnpm test` run). `@plumbus/core/testing` (0.8.9+) exports `forceGc`, `assertGarbageCollected`, and `assertBoundedHeapGrowth` for writing bounded-memory and leak-regression tests.

## Matching the publication runtime

All GitHub Actions jobs (lint, unit tests, Protocol A crash-matrix, and npm
publication) use the pinned **Ubuntu 24.04** runner (`ubuntu-24.04`).

The npm publish workflow runs on **Node.js 24**. Run release validation with that
Node major locally as well (`node --version`), and use `pnpm test --force` after
switching runtimes so Turborepo does not reuse results produced by another Node
version. Passing the suite on Node 22 alone does not verify the publication job.

The provider timeout tests use a local HTTP server and Node's real `fetch`.
Their dispatcher fixtures cover both `undici.globalDispatcher.1` and
`undici.globalDispatcher.2`: instrument the slot the provider selects, and restore
each original property descriptor even when a request fails. A dispatcher slot
that Node created can be writable but non-configurable; it must be restored, not
deleted. Check both the non-streaming and streaming requests reach the fixture.
Run this regression file with Node 22 and Node 24 when changing those fixtures:

```bash
pnpm --filter @plumbus/core exec vitest run src/ai/__tests__/provider-timeout.test.ts
```

## Setup

```typescript
import { describe, it, expect } from "vitest";
import {
  createTestContext,
  runCapability,
  simulateFlow,
  mockAI,
  mockEvents,
  assertAccessDenied,
  assertCapabilityAllowed,
} from "@plumbus/core/testing";
```

## Testing Capabilities

### runCapability

Execute a capability in an isolated test context:

```typescript
import { runCapability } from "@plumbus/core/testing";
import { getUser } from "../capabilities/users/get-user/capability.js";

describe("getUser", () => {
  it("returns the user", async () => {
    const result = await runCapability(getUser, { userId: "u-1" }, {
      auth: { userId: "u-1", roles: ["user"], tenantId: "t-1" },
      data: {
        User: [{ id: "u-1", name: "Alice", tenantId: "t-1" }],
      },
    });

    expect(result.success).toBe(true);
    expect(result.data.name).toBe("Alice");
  });

  it("returns 404 for missing user", async () => {
    const result = await runCapability(getUser, { userId: "invalid" }, {
      auth: { userId: "u-1", roles: ["user"], tenantId: "t-1" },
      data: { User: [] },
    });

    expect(result.success).toBe(false);
    expect(result.error?.code).toBe("notFound");
  });
});
```

### RunCapabilityOptions

`RunCapabilityOptions` extends `TestContextOptions` — every service the test context creates can be overridden.

```typescript
interface RunCapabilityOptions {
  // Auth & data fixtures
  auth?: Partial<AuthContext>;
  data?: Record<string, Record<string, unknown>[]>;
  entities?: EntityDefinition[];          // Enable field-type validation on writes

  // Service overrides — substitute mocks or fakes
  ai?: AIService | AIResponse;            // Pass a pre-built service, or shorthand response
  events?: EventService;                  // Capture or assert event emissions
  flows?: FlowService;                    // Capture flow.start calls
  audit?: AuditService;                   // Capture audit writes
  logger?: LoggerService;                 // Quiet logs or assert log lines
  time?: TimeService | Date;              // Pin "now" for deterministic tests
  config?: Record<string, unknown>;       // Stub ctx.config

  // Capability registry for nested invoke
  capabilities?: CapabilityContract[];    // Wire ctx.capabilities.invoke in tests
  idempotencyStore?: IdempotencyStore;    // For invoke(name, input, { idempotencyKey })

  // Escape hatch
  ctx?: ExecutionContext;                 // Bypass everything above and provide a full custom context
}
```

Common uses:

- **`time: new Date("2024-01-15T12:00:00Z")`** — pin `ctx.time.now()` for snapshot stability.
- **`events: createMockEventService()`** — assert `ctx.events.emit` calls instead of letting them go to the outbox mock.
- **`ai: { generate: { text: "fixed reply" } }`** — shorthand for a one-shot `AIService` that always returns this response from `generate()`.

### Field-Type Validation

Pass entity definitions via the `entities` option to catch type mismatches at test time (e.g. inserting a float into an integer field):

```typescript
import { runCapability } from "@plumbus/core/testing";
import { timelineEventEntity } from "../entities/timeline-event.entity.js";
import { createTimelineEvent } from "../capabilities/default/create-timeline-event/capability.js";

const result = await runCapability(createTimelineEvent, input, {
  auth: { roles: ["user"] },
  entities: [timelineEventEntity],
  data: {
    ProjectMembership: [{ id: "mem_1", projectId: "proj_1", userId: "test-user", role: "owner" }],
  },
});
```

When `entities` is provided, the mock data store validates every `create()` and `update()` call against the entity's field descriptors. A `field.number()` column rejects non-integer values, `field.enum()` rejects invalid values, etc.

## Canonical capability names in tests

Registry lookups, `runCapability`, `simulateFlow` step overrides, and `ctx.capabilities.invoke` use **canonical names** (`<domain>.<capabilityName>`). Pass the capability definition object to `runCapability(getUser, …)` when possible; when using string keys (e.g. `capabilityResults`), use canonical names.

Register capabilities for nested invoke or production-like flow step execution:

```typescript
const ctx = createTestContext({
  capabilities: [getInvoice, chargeCard],
  auth: { roles: ["billing"], tenantId: "t-1" },
});

await ctx.capabilities.invoke("billing.getInvoice", { invoiceId: "inv_1" });
```

## Testing Flows

### simulateFlow

Simulate a flow execution step by step:

```typescript
import { simulateFlow } from "@plumbus/core/testing";
import { orderFulfillment } from "../flows/orders/order-fulfillment/flow.js";

describe("orderFulfillment", () => {
  it("completes all steps when payment succeeds", async () => {
    const result = await simulateFlow(orderFulfillment, { orderId: "o-1" }, {
      auth: { roles: ["admin"], tenantId: "t-1" },
      capabilityResults: {
        "orders.validateOrder": { success: true, data: { valid: true } },
        "billing.processPayment": { success: true, data: { paymentStatus: "success" } },
        "shipping.createShipment": { success: true, data: { shipmentId: "s-1" } },
      },
      conditionResults: {
        checkInventory: true,
      },
    });

    expect(result.status).toBe("completed");
    expect(result.history).toHaveLength(5);
  });

  it("cancels order when payment fails", async () => {
    const result = await simulateFlow(orderFulfillment, { orderId: "o-1" }, {
      capabilityResults: {
        "orders.validateOrder": { success: true },
        "billing.processPayment": { success: true, data: { paymentStatus: "failed" } },
        "orders.cancelOrder": { success: true },
      },
      conditionResults: {
        checkInventory: false,
      },
    });

    expect(result.status).toBe("completed");
    const cancelStep = result.history.find(h => h.stepName === "cancelOrder");
    expect(cancelStep?.status).toBe("completed");
  });
});
```

### Job blocking in flow simulation

When you pass `capabilities` in `simulateFlow` options, the simulator uses the same job-blocking step executor as production. A flow step that references a `kind: 'job'` capability fails with `dependencyViolation` / `unsupportedTargetKind`:

```typescript
const result = await simulateFlow(reportFlow, {}, {
  capabilities: [generateReportJob],
  auth: { roles: ["admin"] },
});
expect(result.status).toBe("failed");
```

Use `capabilityResults` to stub step outputs without registering real handlers; use `capabilities` when you need real invoke behavior or production-like step execution.

### FlowSimulationResult

```typescript
interface FlowSimulationResult {
  status: FlowStatus;
  history: StepHistoryEntry[];
  state: unknown;
  stepResults: Map<string, StepResult>;
  error?: string;
}
```

## Testing Security

### Access Policy Testing

```typescript
import {
  assertAccessAllowed,
  assertAccessDenied,
  assertCapabilityDenied,
  assertCapabilityAllowed,
  assertTenantIsolation,
  unauthenticated,
  adminAuth,
  serviceAccountAuth,
} from "@plumbus/core/testing";

describe("security", () => {
  it("denies unauthenticated access", async () => {
    await assertCapabilityDenied(createOrder, orderInput, {
      auth: unauthenticated(),
    });
  });

  it("allows admin access", async () => {
    await assertCapabilityAllowed(createOrder, orderInput, {
      auth: adminAuth("tenant-1"),
    });
  });

  it("enforces tenant isolation", async () => {
    const { sameTenantResult, crossTenantResult } = await assertTenantIsolation(
      getOrders,
      {},
      "tenant-1",
      {
        entities: [Order], // says that Order is tenantScoped
        data: {
          Order: [
            { id: "1", tenantId: "tenant-1" },
            { id: "2", tenantId: "tenant-2" },
          ],
        },
      },
    );

    expect(sameTenantResult).toMatchObject({ data: { orders: [{ id: "1" }] } });
    expect(crossTenantResult).toMatchObject({ data: { orders: [] } });
  });

  it("works with service accounts", async () => {
    await assertCapabilityAllowed(processEvent, eventPayload, {
      auth: serviceAccountAuth("event-worker"),
    });
  });
});
```

**Tenants in test data (core 0.9.0-beta.35+).** In-memory data shows every row to every tenant, so a test can pass without proving isolation. Pass `entities` and `enforceTenantScope: true` to `createTestContext` or `runCapability` to apply the production rule: a tenant-scoped entity shows and changes only the caller's rows, stamps created rows with the caller's tenant, and refuses a caller without one. Data of an entity missing from `entities` is refused, because the rule cannot be applied to it. A capability with `access.tenantScoped: false` crosses tenants, as on the server. `assertTenantIsolation` turns it on when `entities` are given, and warns when it gets data without them. It returns both results and asserts nothing itself.

### Auth Helpers

| Helper | Returns |
|--------|---------|
| `unauthenticated()` | `AuthContext` with no roles/scopes |
| `adminAuth(tenantId?)` | `AuthContext` with admin role |
| `serviceAccountAuth(id)` | `AuthContext` for service account |
| `assertPlumbusError` / `assertValidationError` | Assert structured error codes on thrown errors |
| `createTestAuth` / `createTestData` | Build partial auth/data fixtures for `createTestContext` |
| `mockAudit` / `mockLogger` | Capture audit records and log lines in tests |

## Testing Governance

```typescript
import {
  evaluateGovernance,
  assertGovernanceSignals,
  assertNoGovernanceSignal,
  assertMaxSeverity,
  assertPolicyCompliance,
  assertPolicyNonCompliance,
  emptyInventory,
} from "@plumbus/core/testing";

describe("governance", () => {
  it("flags missing field classification", () => {
    const inventory = emptyInventory({
      entities: [unclassifiedEntity],
    });

    const result = evaluateGovernance(
      [ruleMissingFieldClassification],
      inventory,
    );

    assertGovernanceSignals(result, ["missing-field-classification"]);
  });

  it("passes SOC2 compliance", () => {
    assertPolicyCompliance(fullInventory, "SOC2");
  });

  it("fails HIPAA without encryption", () => {
    assertPolicyNonCompliance(inventoryWithoutEncryption, "HIPAA");
  });

  it("has no critical severity issues", () => {
    const result = evaluateGovernance(allRules, inventory);
    assertMaxSeverity(result, "warning");
  });
});
```

## Mock Utilities

### createTestContext

Build a full `ExecutionContext` with in-memory mocks:

```typescript
const ctx = createTestContext({
  auth: {
    userId: "u-1",
    roles: ["admin"],
    scopes: ["users:write"],
    tenantId: "t-1",
  },
  data: {
    User: [{ id: "u-1", name: "Alice" }],
    Order: [],
  },
});
```

### mockAI

Provide predetermined AI responses:

```typescript
const ai = mockAI({
  generate: {
    department: "billing",
    urgency: "high",
    confidence: 0.95,
  },
});
```

Both `generate()` and `generateWithUsage()` use the same `generate` response key. `generateWithUsage()` wraps the response in `{ data, usage }` automatically, with estimated token counts derived from the config/response string lengths (~4 chars per token; image bytes are not counted).

`mockAI` sets `features.imageInput` and accepts `images` on `generate`, `generateWithUsage`, `streamGenerate` and `extract`, checking each like the real service (the declared `mediaType` must match the bytes, else `AIInvalidRequestError`).

### mockAIProvider

To run the real AI service (image checks, the provider capability refusal, size guard, budgets, ledger rows) against a scripted adapter, give `createAIService` a `mockAIProvider`:

```typescript
import { createAIService, singleProviderConfig } from '@plumbus/core';
import { mockAIProvider, blankPng } from '@plumbus/core/testing';

const provider = mockAIProvider({ respond: { title: 'Sets' } });
const ai = createAIService(singleProviderConfig(provider));
await ai.extract({ schema, text: '', images: [{ mediaType: 'image/png', data: blankPng(16, 20) }] });
expect(provider.hadImages()).toBe(true);           // provider.requests holds every ProviderRequest

const textOnly = mockAIProvider({ capabilities: { imageInput: false } });
// → rejects with AIImageInputUnsupportedError, and textOnly.requests stays empty
```

`respond` is a string, a value sent as JSON, or a function of the request; `usage` sets the reported tokens; `capabilities.imageInputLimits` exercises the size guard. Pass the service as `createTestContext({ ai })`.

### mockEvents

Track emitted events:

```typescript
const events = mockEvents();
// ... run capability that emits events ...
expect(events.emitted).toContainEqual({
  eventName: "order.placed",
  payload: expect.objectContaining({ orderId: "o-1" }),
});
```

### mockFlows

Track flow operations:

```typescript
const flows = mockFlows();
// ... run capability ...
expect(flows.started).toContainEqual({
  flowName: "orderFulfillment",
  input: expect.objectContaining({ orderId: "o-1" }),
});
```

`mockFlows()` records every `ctx.flows.wake(id)` in `flows.woken` and answers
`{ executionId, woken: true, status: 'waiting' }` unless `wakes` scripts another result:

```typescript
const flows = mockFlows({
  wakes: { "exec-9": { executionId: "exec-9", woken: false, reason: "finished", status: "completed" } },
});
// ... run the capability that wakes waiting executions ...
expect(flows.woken).toEqual(["exec-1", "exec-9"]);
```

`mockFlows(options?)` also accepts scripted responses, so a capability that reads a flow
back can be driven deterministically:

```typescript
const flows = mockFlows({
  // what `ctx.flows.status(id)` returns, keyed by execution id
  statuses: { "exec-1": { id: "exec-1", flowName: "refundFlow", status: "completed" } },
  // what `ctx.flows.describe(name)` returns, keyed by flow name — used when binding flows as model tools
  describe: { refundFlow: { name: "refundFlow", domain: "billing", inputSchema: refundInputSchema } },
});
```

### fixedTime

Deterministic clock:

```typescript
const time = fixedTime(new Date("2025-01-01T00:00:00Z"));
expect(time.now()).toEqual(new Date("2025-01-01T00:00:00Z"));
```

### createInMemoryRepository

In-memory repository for unit tests:

```typescript
const repo = createInMemoryRepository([
  { id: "u-1", name: "Alice" },
  { id: "u-2", name: "Bob" },
]);

const user = await repo.findById("u-1");
expect(user?.name).toBe("Alice");

// aggregate() is supported — same semantics as the Drizzle repository
const [totals] = await repo.aggregate({}, { sum: "score", count: true });
expect(totals).toMatchObject({ sum_score: expect.any(Number), count: 2 });

// updateWhere() is supported too — compare-and-set with the same result shape
const claim = await repo.updateWhere("u-1", { name: "Alice" }, { name: "Alicia" });
expect(claim).toMatchObject({ matched: true, row: { name: "Alicia" } });

// A predicate that no longer holds writes nothing.
const stale = await repo.updateWhere("u-1", { name: "Alice" }, { name: "Al" });
expect(stale).toMatchObject({ matched: false, row: null });
```

`updateWhere` matches `null` in a predicate as SQL `IS NULL`, exactly like the Drizzle
repository, so lease- and revision-based code paths exercise the real semantics under
test. See [Data Layer → updateWhere](../sdk-reference/data-layer.md#updatewhereid-predicate-updates).

`createTestContext()` wires the same in-memory implementation into `ctx.data`, so capability tests can call `ctx.data.Entity.aggregate()` without a database. See [Data Layer → aggregate](../sdk-reference/data-layer.md#aggregatequery-options).

## E2E Testing

For generated browser configs, prefer an import-free `vitest.config.e2e.ts` that exports a plain object. This keeps consumer apps runnable through the framework wrapper without requiring a direct `vitest` install just to resolve `vitest/config` from the app workspace.

### createE2EServer

Boot a full Plumbus server for integration tests:

```typescript
import { createE2EServer, createTestBearerHeader } from "@plumbus/core/testing";

describe("API E2E", () => {
  let e2e: E2EServerContext;

  beforeAll(async () => {
    e2e = await createE2EServer({
      capabilities: [getUser, createUser],
      entities: [User],
    });
  });

  afterAll(async () => {
    await e2e.close();
  });

  it("GET /api/users/get-user", async () => {
    const res = await e2e.fetch("/api/users/get-user?userId=u-1", {
      headers: createTestBearerHeader({ roles: ["user"] }),
    });

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.name).toBe("Alice");
  });
});
```

### Testing MCP capabilities

```ts
import { createTestMcpServer } from '@plumbus/mcp/testing';
import { mcpTaskEntity } from '@plumbus/mcp';
import { myJobCapability } from '../app/capabilities/my-job/capability.js';

const { client, close } = await createTestMcpServer({
  capabilities: [myJobCapability],
  entities: [mcpTaskEntity],
  auth: { userId: 'u1', roles: ['user'], scopes: [], provider: 'mcp' },
});

try {
  const result = await client.callTool({
    name: 'myJobCapability',
    arguments: { ... },
    _meta: { taskMetadata: {} },
  } as any);
  // ... assert on result.task.taskId, poll tasks/get, etc.
} finally {
  await close();
}
```

`createTestMcpServer` also accepts `idempotencyStore` (default in-memory) for testing idempotent tools: call the tool twice with the same `idempotencyKey` argument and assert one side effect. See [Idempotency](../core-concepts/idempotency.md).

It also accepts `server` (identity + instructions; an instructions function receives the `auth` principal — read it back with `client.getServerVersion()` / `client.getInstructions()`), `isToolAvailable` and `maxToolInputElements`. Renamed tools (`mcp.name`) are called by their public name; assert audit rows and hook payloads under the canonical name.

See [packages/mcp/README.md](../../packages/mcp/README.md) for the full testing API.

## Scaffolding Test Files

Generate test boilerplate from CLI:

```bash
plumbus capability new getUser --kind query --domain users
# Creates capability.ts AND tests/get-user.test.ts

plumbus flow new orderFulfillment --domain orders
# Creates flow.ts AND tests/order-fulfillment.test.ts
```

Or programmatically:

```typescript
import {
  generateCapabilityTest,
  generateFlowTest,
  generateSecurityTest,
  generateGovernanceTest,
} from "@plumbus/core/testing";

const testCode = generateCapabilityTest("getUser", "users", "query");
const flowTest = generateFlowTest("orderFulfillment", "orders");
const secTest = generateSecurityTest("createOrder", "orders");
const govTest = generateGovernanceTest("orders");
```

## Running Tests

```bash
# Run all tests
pnpm test

# Run browser E2E from a consumer app with an already running frontend
plumbus test --config frontend/e2e/vitest.config.e2e.ts

# Let the framework manage the frontend server lifecycle for browser E2E
plumbus e2e

# Run specific test file
plumbus test path/to/test.test.ts

# Watch mode
plumbus test --watch

# Coverage (when supported by your vitest config)
plumbus test --coverage
```


Custom execution-context fixtures must inject an audit service when exercising audited capabilities; missing audit wiring now fails explicitly. The E2E helper's database stub supports the audit writer's idempotent insert chain, without persisting audit records to a real database. Use an actual database/audit writer when testing persistence guarantees.


Framework stabilization integration tests start disposable PostgreSQL and Redis instances, using separate connections for race tests. Install `redis-server` and PostgreSQL binaries; `PLUMBUS_TEST_POSTGRES_BIN` overrides `/usr/lib/postgresql/16/bin`. Fixtures use a private temporary Unix socket for PostgreSQL and stop processes they start. Tests exercise real SQL guards, tick transactions, queue scripts, replay, and job publication recovery.

The PR test and publish workflows pin `ubuntu-24.04` and install `redis-server` and `postgresql-16` explicitly before running the suite. Keep the runner image aligned with the PostgreSQL package and fixture paths: `ubuntu-latest` can move to a release that no longer provides PostgreSQL 16 (as happened with Ubuntu 26.04). For local Ubuntu 24.04 development, install the same prerequisites once:

```bash
sudo apt-get update
sudo apt-get install --yes --no-install-recommends redis-server postgresql-16
redis-server --version
/usr/lib/postgresql/16/bin/initdb --version
/usr/lib/postgresql/16/bin/pg_ctl --version
```

`spawn redis-server ENOENT` means the Redis executable is missing from `PATH`; installing the npm `redis` client does not install that server executable. The stabilization fixtures need no shared database service: they start isolated processes. The `PLUMBUS_PG_TEST`-gated auth store suite needs a running server; CI starts one with `scripts/start-test-postgres.sh` (see [auth testing](../auth/testing.md#postgresql-store-integration-tests)). These integration tests remain required and are not silently skipped when a prerequisite is missing.

The durable dispatch, approval and tenant data-plane suites (`*.pg.test.ts` in core) are different: they connect to a reachable, isolated PostgreSQL test database with password authentication instead of starting their own server, and they fail rather than skip without one. Set `PLUMBUS_TEST_PG_HOST`, `PLUMBUS_TEST_PG_PORT` (required), `PLUMBUS_TEST_PG_DATABASE`, `PLUMBUS_TEST_PG_USER`, and `PLUMBUS_TEST_PG_PASSWORD`; never point them at application data. The PR test and publish workflows provide a `postgres:16` service container for these suites alongside the installed binaries, and `turbo.json` passes the variables through to the test tasks.

The standalone voice/ledger declaration build uses strict TypeScript, matching the repository. This preserves discriminated-union narrowing when public SDK barrels pull in additional modules.

The Turbo dry-run integration test allows 20 seconds around its independently bounded 15-second child process. Dependency-graph scans under concurrent test load can exceed Vitest's default five-second limit; its assertions and package/worker concurrency limits remain unchanged.
