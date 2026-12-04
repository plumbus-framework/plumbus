# Testing

## Vitest 5 migration

Plumbus supplies Vitest **5.0.5** and Vite. Use Node 22.12+ on the 22.x line, Node 24.x, or Node 26+. Do not install `vitest` or `vite` separately in consumer apps; run `plumbus test`, and import config helpers from `@plumbus/core/vitest`.

Replace `poolOptions`/`singleFork` with top-level `maxWorkers: 1` and `fileParallelism: false` for serial E2E files. Use `VITEST_MAX_WORKERS` for the framework checkout; `minWorkers` and the old thread/fork environment variables are removed. Newly generated E2E configs already use the new options; review existing app-owned configs before editing them. Exclude `**/vitest.config.*` while retaining node_modules/git exclusions: the config file itself matches `**/*.e2e.ts`.

Vitest 5 clears mock call history before each test by default. Put per-test setup in `beforeEach`, await `.resolves`/`.rejects` assertions, keep `vi.mock`/`vi.hoisted` at module scope, and use normal functions/classes for constructor mocks. Node-based Playwright E2E tests continue to use `@plumbus/core/testing`; Vitest Browser Mode requires the new Playwright provider factory instead of `provider: "playwright"`.

Plumbus provides test utilities for testing capabilities, flows, and AI interactions in isolation.

## Test Utilities

Import from `@plumbus/core/testing`:

```ts
import { runCapability, simulateFlow, mockAI, createTestContext } from "@plumbus/core/testing";
```

### `runCapability`

Execute a capability in an isolated test environment:

```ts
const result = await runCapability(
  getUser,
  { userId: "usr_123" },
  {
    auth: { userId: "admin_1", roles: ["admin"], scopes: [], provider: "test" },
    data: {
      User: [{ id: "usr_123", name: "Alice", email: "alice@test.com" }],
    },
  },
);

expect(result.success).toBe(true);
expect(result.data?.name).toBe("Alice");
```

### Paginated list capabilities

When testing `kind: 'query'` list endpoints that paginate via `findMany` + `count`, assert:

- Page 2 returns a different slice than page 1 (when `total > limit`)
- `total` reflects filtered row count, not just `items.length`
- `search`, `sortBy`, and filter params change which rows appear

```ts
const page1 = await runCapability(listStaff, { page: 1, limit: 2 }, { ctx });
const page2 = await runCapability(listStaff, { page: 2, limit: 2 }, { ctx });
expect(page1.success && page1.data).toBeTruthy();
expect(page2.success && page2.data).toBeTruthy();
expect(page1.data.items).not.toEqual(page2.data.items);
expect(page1.data.total).toBeGreaterThan(page1.data.limit);
```

### Aggregate / dashboard capabilities

When testing capabilities that call `aggregate()` (totals, grouped rollups, `COUNT(DISTINCT)`), use `createTestContext()` or `createInMemoryRepository()` — both mirror production aggregate semantics without a database:

- Assert **grand totals** return a single row (even over an empty filter scope, where `SUM` is `0`)
- Assert **GROUP BY** returns one row per group with the expected `sum_*` / `count` / `countDistinct_*` keys
- Assert **filters** (`query`, `dateFilters`, `search`, `in`, `notEq`) narrow the scope the same way as `findMany`/`count`
- Assert **empty scope** for grouped queries returns no rows; ungrouped empty scope returns `[{ sum_*: 0, count: 0 }]`

```ts
const ctx = createTestContext({
  data: {
    Ledger: [
      { id: "1", provider: "openai", cost: 1.5 },
      { id: "2", provider: "openai", cost: 2.5 },
      { id: "3", provider: "anthropic", cost: 3 },
    ],
  },
});

const rows = await ctx.data.Ledger.aggregate(
  { provider: "openai" },
  { sum: "cost", count: true },
);
expect(rows).toEqual([{ sum_cost: 4, count: 2 }]);
```

See [entities.md](./entities.md#aggregates-sum--group-by--distinct) for result shape and guards.

### `simulateFlow`

Simulate flow execution and inspect step history:

```ts
import { refundApproval } from "../refundApproval/flow.js";

const execution = await simulateFlow(
  refundApproval,
  { refundId: "rf_1", amount: 50 },
  {
    capabilityResults: {
      "billing.validateRefund": { valid: true },
    },
  },
);

expect(execution.status).toBe("completed");
expect(execution.history.length).toBeGreaterThan(0);
expect(execution.history[0]?.stepName).toBe("validateRefund");
```

### `mockAI`

Mock AI provider responses:

```ts
const ctx = createTestContext({
  ai: mockAI({
    generate: { summary: "Customer wants refund", priority: "high", sentiment: "negative" },
  }),
});

const result = await ctx.ai.generate({ prompt: "summarizeTicket", input: { ticketText: "..." } });
expect(result.priority).toBe("high");
```

`mockAI` keys responses by **operation** (`generate`, `extract`, `classify`, `retrieve`), not by prompt name. All prompts share the configured response for each operation.

`mockAI` accepts `images` and checks them like the real service. To test the provider path (image capability refusal, size guard, ledger), build the real service over a scripted adapter: `createAIService(singleProviderConfig(mockAIProvider({ respond, capabilities })))` and pass it as `createTestContext({ ai })`; `provider.requests` / `provider.hadImages()` show what was sent. `mockAIProvider` and `blankPng` come from `@plumbus/core/testing`.

### `createTestContext`

Build a test `ctx` with controllable mocks:

```ts
const ctx = createTestContext({
  auth: { userId: "usr_1", roles: ["admin"], scopes: ["users:read"], provider: "test" },
  data: {
    User: [{ id: "usr_1", name: "Alice" }],
    Order: [],
  },
  // Register capabilities for ctx.capabilities.invoke (canonical names)
  capabilities: [getInvoice, chargeCard],
});
```

The in-memory repositories behave like the database ones for reads: an empty `in` list matches nothing, `limit` is honoured exactly, `exists` and `findPage` work, and the read ceiling applies (1000 rows, `warn`). To make a test fail on an unbounded read, pass `readCeiling: createReadCeilingPolicy({ maxRows: 50, mode: 'error' })` (from `@plumbus/core`) with fixtures larger than 50 rows.

Use **canonical names** (`users.getUser`, `billing.getInvoice`) in flow `capabilityResults` keys and invoke calls. Pass `capabilities` to `simulateFlow` when you need production-like step execution (including job blocking for `kind: 'job'` steps):

```ts
const execution = await simulateFlow(myFlow, input, {
  capabilities: [validateOrder, processPayment],
  auth: { roles: ["admin"], tenantId: "t-1" },
});
```

### A test's own schema in a shared test database

A suite that runs against a kept test database (one per checkout, shared by every suite) must not
create a database per run. It works in a schema of its own instead, and leaves the database as it
found it. `@plumbus/core/testing` spells that DDL once, quoted, so the application never hand-rolls
schema namespacing:

```ts
import { createTestSchema, dropTestSchema, recreateTestSchema, emptyTestDatabase,
  setTestSearchPath, setTestRoleSearchPath, testSearchPathStatement, testTableName } from '@plumbus/core/testing';
import { outboxTable } from '@plumbus/core';

await createTestSchema(db, own, { ifNotExists: true });   // CREATE SCHEMA "own"
await setTestSearchPath(tx, [own, 'public'], { local: true });
const tables = [testTableName(outboxTable)];                // the framework's table names, not literals
await dropTestSchema(db, own);                              // DROP SCHEMA IF EXISTS "own" CASCADE
await emptyTestDatabase(db);                                // every schema of its own dropped, `public` made again
```

`createTestSchemaStatement`, `dropTestSchemaStatement` and `testSearchPathStatement` give the same
statements as text, for a session that takes SQL text (`psql`). `hasMigrationHistory(db)` (from
`@plumbus/core`) says whether a database has its migration history table, without creating it as
`readPendingMigrations` does. None of these are for production paths: package schemas are made by
the migration runner.

### The light entry: `@plumbus/core/testing/light`

`@plumbus/core/testing` carries the mock context, the capability runner, the flow simulator and
the security helpers, so importing it loads the framework (the data layer, Drizzle, the server).
A test file that needs only Vitest's API pays for that in every fresh worker, for nothing it
uses. Import from the light entry instead when the file uses nothing but these names:

```ts
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from '@plumbus/core/testing/light';
```

- Use it for pure functions, React components, config and script checks, and in every
  `setupFiles` module (a setup file runs before each test file; one that imports
  `@plumbus/core` or `@plumbus/core/testing` makes every file pay for the framework).
- Keep `@plumbus/core/testing` for `runCapability`, `createTestContext`, `simulateFlow`,
  `mockAI`, the security and governance helpers, the test-schema helpers and Playwright. A file
  may import Vitest's names from either entry; they are the same objects.
- `vi.mock` / `vi.hoisted` work the same through both entries.

The light entry also exports `setDefaultReadCeiling({ maxRows?, mode? })`: the read ceiling of
every repository built without a policy of its own (`createRepository` called directly, an
`EntityRegistry` the host never configured). It loads nothing; the setting is applied when the
data layer is loaded, and at once if it already is. A setup file that wants direct repositories
to refuse over-ceiling reads as `ctx.data` does under `PLUMBUS_READ_CEILING_MODE=error`:

```ts
// test-setup.ts — runs before every test file, loads nothing of the framework
import { setDefaultReadCeiling } from '@plumbus/core/testing/light';

setDefaultReadCeiling({ mode: 'error' });      // {} puts the defaults back (1000 rows, warn)
```

The same function is exported from `@plumbus/core` for a host's own bootstrap. It does not
change `ctx.data`, which the server and worker configure from `data.readCeiling` /
`data.readCeilingMode`.

## Security Test Patterns

```ts
import { assertCapabilityDenied } from "@plumbus/core/testing";

// Assert unauthorized access is rejected (returns { success: false }, does not throw)
const denied = await runCapability(
  deleteUser,
  { userId: "usr_1" },
  { auth: { roles: ["viewer"], scopes: [], provider: "test" } },
);
expect(denied.success).toBe(false);
expect(denied.error?.code).toBe("forbidden");

// Or use the helper
await assertCapabilityDenied(deleteUser, { userId: "usr_1" }, {
  auth: { roles: ["viewer"], scopes: [], provider: "test" },
});
```

## Governance Test Patterns

```ts
import { evaluateGovernance } from "@plumbus/core/testing";

const result = evaluateGovernance(rules, inventory);
const signals = result.signals;
const highSeverity = signals.filter(s => s.severity === "high");
expect(highSeverity).toHaveLength(0);
```

## Test File Location

Place tests alongside their source:

```
app/capabilities/users/getUser/
  capability.ts
  impl.ts
  tests/
    getUser.test.ts
    fixtures/
```

## E2E Browser Tests

Plumbus provides vitest + Playwright end-to-end testing for generated Next.js frontends. Tests run in Node via vitest and control a real browser through Playwright — both provided by the framework, no additional packages needed.

### CLI Scaffolding

```bash
# Scan the frontend and generate E2E tests
plumbus ui e2e

# Custom output directory and base URL
plumbus ui e2e e2e-tests --frontend-dir frontend --base-url "$E2E_BASE_URL"
```

This scans `frontend/app/**/page.tsx` for ActionPanel usage and generates:
- `vitest.config.e2e.ts` — vitest configuration for e2e tests
- `{page}.e2e.ts` — One test file per page, covering form submission and error assertions

### Manual E2E Test Writing

Import from `@plumbus/core/testing`:

```ts
import { createE2EServer, createTestBearerHeader } from "@plumbus/core/testing";
```

#### API-Level E2E

```ts
import { createE2EServer } from "@plumbus/core/testing";

let e2e;
beforeAll(async () => {
  e2e = await createE2EServer({ capabilities: [myCapability] });
});
afterAll(async () => { await e2e.close(); });

it("responds to capability route", async () => {
  const res = await e2e.fetch("/api/my-capability", {
    method: "POST",
    body: JSON.stringify({ input: "test" }),
  });
  expect(res.ok).toBe(true);
});
```

#### Browser-Level E2E (vitest + Playwright)

Generated test files use vitest as the test runner with Playwright for browser automation:

```ts
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { chromium, type Browser, type Page } from "@plumbus/core/testing";

describe("Project page", () => {
  let browser: Browser;
  let page: Page;

  beforeAll(async () => {
    browser = await chromium.launch();
    page = await browser.newPage();
    await page.goto(`${process.env.E2E_BASE_URL}/project`);
    await page.waitForLoadState("networkidle");
  }, 30_000);

  afterAll(async () => {
    await page?.close();
    await browser?.close();
  });

  it("renders the page", async () => {
    const main = await page.locator("main").count();
    expect(main).toBeGreaterThan(0);
  });
});
```

From core 0.8.4, Playwright loads the first time a test uses `chromium`, `firefox` or `webkit`, so unit tests that import `@plumbus/core/testing` without opening a browser don't pay for it.

The framework scaffolds page descriptors:

```ts
import { generateE2ETest, type E2EPageDescriptor } from "@plumbus/core/testing";

const page: E2EPageDescriptor = {
  route: "/project",
  pageName: "Project",
  actions: [
    { title: "Open a new biography", submitLabel: "Create project", fields: ["title", "subjectName"] },
  ],
  queries: [{ title: "Budget and readiness" }],
};

const testCode = generateE2ETest(page);
```

### Running E2E Tests

```bash
# Install Playwright browsers (one-time, from framework)
cd node_modules/@plumbus/core && npx playwright install chromium

# Run E2E tests
plumbus test --config frontend/e2e/vitest.config.e2e.ts
```

## Framework-Provided Dependencies — DO NOT Install Separately

The framework includes **vitest**, **zod**, and **playwright** as dependencies of `@plumbus/core`. Consumer apps must **never** add these to their own `package.json`. Import them through the framework:

```ts
// Zod — use for schema definitions in prompts, events, etc.
import { z } from "@plumbus/core/zod";

// Vitest — available at runtime when plumbus test runs tests
import { describe, it, expect } from "vitest";

// Vitest config — for vitest.config.ts files
import { defineConfig } from "@plumbus/core/vitest";

// Playwright + test utilities — for e2e tests
import { chromium, type Browser, type Page } from "@plumbus/core/testing";

// Test utilities — for unit/integration tests
import { runCapability, createTestContext, mockAI } from "@plumbus/core/testing";

// Vitest's API alone — for tests that use none of the utilities (loads no framework code)
import { describe, it, expect, vi } from "@plumbus/core/testing/light";
```

Run tests with `plumbus test` — not `vitest run` or `npx vitest`.
