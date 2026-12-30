# Data Layer Reference

The Plumbus data layer handles database schema generation, migrations, repositories, and tenant isolation — all derived from entity definitions.

## Architecture

```
Entity Definitions
       │
       ▼
┌──────────────────┐
│ Schema Generator │ ← generateDrizzleSchema()
│                  │
│ EntityDefinition │
│ → Drizzle Table  │
└────────┬─────────┘
         │
┌────────▼─────────┐     ┌──────────────┐
│ EntityRegistry   │────▶│ DataService  │
│                  │     │              │
│ register(entity) │     │ ctx.data.User│
│ createDataService│     │ ctx.data.Ord.│
└────────┬─────────┘     └──────────────┘
         │
┌────────▼─────────┐
│ Migrations       │
│                  │
│ generate → apply │
│ → rollback       │
└──────────────────┘
```

## EntityRegistry

Central registry that manages all entities and their database tables:

```typescript
import { EntityRegistry } from "@plumbus/core";

const registry = new EntityRegistry();

// Register entities
registry.register(UserEntity);
registry.register(OrderEntity);
registry.registerAll([InvoiceEntity, PaymentEntity]);

// Look up
const entity = registry.getEntity("User");
const table = registry.getTable("User");

// List all
const allEntities = registry.getAllEntities();
const allTables = registry.getAllTables();

// Create data service for execution context
// Returns a lazy Proxy over the registered entities: each repository is
// instantiated on first access and memoized for the lifetime of the DataService.
const dataService = registry.createDataService({
  db: drizzleInstance,
  auth: authContext,
  audit: auditService,
});
```

`createDataService` returns a lazy `Proxy` over the entities registered at call time, instantiating and memoizing each entity's `Repository` on first property access while preserving standard object semantics (`Object.keys`, `in`, spread, descriptors, `Object.preventExtensions`/`seal`/`freeze`, and prototype inheritance).

### `bypassTenantScope`

`createDataService({ db, auth, audit, bypassTenantScope })` accepts an optional `bypassTenantScope: boolean`. When `true`, the resulting data service skips the automatic `WHERE tenant_id = $auth.tenantId` predicate on every query. Reserved for two narrow use cases:

1. Internal administrative endpoints that legitimately need cross-tenant access.
2. MCP and HTTP routes serving a capability with `access.tenantScoped: false` (the route generator sets this automatically — see [MCP transports](../mcp/transports.md) and [route generator](../security/security-model.md)).

Setting `bypassTenantScope: true` from application code is a security-sensitive escape hatch — do not enable it unless you have explicitly designed for cross-tenant reads. Tenant-scoped capabilities (the default) must NEVER use `bypassTenantScope: true`.

## createRepository

Creates a repository for a single entity with built-in tenant isolation and audit:

```typescript
import { createRepository } from "@plumbus/core";

const userRepo = createRepository<User>({
  entity: UserEntity,
  table: usersTable,
  db: drizzleInstance,
  auth: authContext,
  audit: auditService,
  softDelete: true,
  bypassTenantScope: false, // Set true for cross-tenant admin access
  encryptionKey: resolveEncryptionKey(), // optional — from PLUMBUS_ENCRYPTION_KEY
});
```

### Field encryption

String fields with `encrypted: true` are encrypted with AES-256-GCM before insert/update when `PLUMBUS_ENCRYPTION_KEY` is set. Reads decrypt values prefixed with `plumbus:enc:v1:`; legacy plaintext rows pass through unchanged. On write mutations (`create`, `createMany`, `update`, `updateWhere`), when the returned `RETURNING` ciphertext matches the ciphertext just produced, the repository overlays the pre-encryption plaintext snapshot directly rather than running redundant AES-256-GCM decryption (columns untouched by the write or modified by the database are still decrypted normally). When the key is set, repositories also reject `findMany`/`aggregate` filters and aggregate functions (`sum`, `avg`, `min`, `max`, `countDistinct`, `groupBy`) on encrypted string columns — see [aggregate → encrypted fields](#aggregatequery-options).

```typescript
import { getEncryptedFields, resolveEncryptionKey } from "@plumbus/core";

const key = resolveEncryptionKey();
const encryptedFieldNames = getEncryptedFields(UserEntity);
```

### Log masking helpers

```typescript
import { getMaskedFields, collectMaskedFieldsFromEntities } from "@plumbus/core";

const masked = getMaskedFields(UserEntity);
const allMasked = collectMaskedFieldsFromEntities(registry.getAllEntities());
```

Audit logs mask sensitive fields automatically. Structured capability loggers use the same field names via `maskKeys` (see [Observability](observability.md)).

### Repository Methods

```typescript
interface Repository<
  T = Record<string, any>,
  TCreate = Record<string, any>,
  TUpdate = Record<string, any>,
> {
  // Find by primary key
  findById(id: string): Promise<T | null>;

  // Create a new record
  create(data: TCreate): Promise<T>;

  // Bulk-create N records atomically and record one summary audit row.
  // Empty arrays short-circuit to []. Use for hot paths that would otherwise
  // call create() in a loop (typically > ~10 records).
  createMany(records: TCreate[]): Promise<T[]>;

  // Update by ID
  update(id: string, updates: TUpdate): Promise<T>;

  // Delete by ID (soft or hard based on config)
  delete(id: string): Promise<void>;

  // Query multiple records
  findMany(query?: Partial<T>, options?: QueryOptions): Promise<T[]>;

  // Query multiple records, reading only the listed fields
  findManyFields?<K extends keyof T>(
    query: Partial<T> | undefined, fields: readonly K[], options?: QueryOptions,
  ): Promise<Pick<T, K>[]>;

  // Count rows matching query (tenant scoping applies like findMany)
  count(query?: Partial<T>, options?: Pick<QueryOptions, 'dateFilters' | 'search' | 'textSearch' | 'in' | 'notEq'>): Promise<number>;

  // SUM / AVG / MIN / MAX / COUNT / COUNT(DISTINCT), optionally grouped — see below
  aggregate(query?: Partial<T>, options?: AggregateOptions): Promise<AggregateRow[]>;

  // Compare-and-set update: applies `updates` only if the row still matches
  // `predicate`. Optional — an adapter may not implement it. See below.
  updateWhere?(
    id: string,
    predicate: Partial<T>,
    updates: TUpdate,
  ): Promise<ConditionalUpdateResult<T>>;
}
```

After running `plumbus generate`, the `TCreate` and `TUpdate` type parameters are populated with generated input types (e.g., `UserCreateInput`, `UserUpdateInput`), giving you compile-time validation on the data passed to `create()` / `createMany()` / `update()`.

The PostgreSQL repository requires an `id` column for `findById`, `update`, `updateWhere` and `delete`. A tenant filter or a conditional predicate alone cannot identify a row. Scoped updates reject a different or null `tenantId` and leave the existing tenant unchanged when given the caller’s own ID. The test repository applies the same tenant rule with `enforceTenantScope` enabled.

A literal `null` in the equality query for `findMany`, `findManyFields`, `count` or `aggregate` matches SQL `IS NULL`. Omit the field to leave it unconstrained.

### `createMany(records)` bulk execution

When a batch needs multiple SQL statements, `createMany` runs them all in one transaction. This applies to both the JSON bulk path and the `INSERT ... VALUES` fallback, which splits batches to stay within PostgreSQL's parameter limit. Database test doubles must implement `transaction(callback)` and pass a transaction client to the callback for these batches. Without transaction support, the repository raises a data error before writing the first chunk.

For batches of 25 or more records on PostgreSQL, `createMany` automatically uses `INSERT INTO ... SELECT ... FROM jsonb_to_recordset($1::jsonb) ... RETURNING ...` executed through Drizzle's prepared query in positional array mode (preserving transaction support, Drizzle query-cache invalidation, and `postgres.js` column/row/value transforms), chunked by both row count (≤ 10,000 rows) and UTF-8 JSON payload size (≤ 4 MiB per statement). Table metadata is extracted lazily on first bulk call and cached per Drizzle table instance. Batches automatically fall back to Drizzle's multi-row `INSERT ... VALUES` whenever any record contains client-side `$defaultFn` / `$onUpdateFn` / generated columns, Drizzle implicit `keyAsName` columns (so `casing` transforms stay exact), property names exceeding PostgreSQL's 63-byte identifier limit, heterogeneous omissions on columns with Drizzle-declared DB `DEFAULT`s (note: database-only defaults not declared on the Drizzle column receive `NULL` when omitted in heterogeneous batches, and `jsonb_to_recordset` casts to the Drizzle-declared column types so drifted schemas should be migrated first), `json` or unsupported column types, lone Unicode surrogates, custom `toJSON()` / `toISOString()` / `valueOf()` / `getTime()` / invalid `Date` or boxed primitives (including cross-realm) on `jsonb` or date/timestamp columns, single rows exceeding 4 MiB, or JS-type mismatches. All non-identity `RETURNING` columns run Drizzle's `mapFromDriverValue` decoder, and well-formed encrypted fields overlay their pre-encryption plaintext snapshots when returned ciphertexts match.

### `updateWhere(id, predicate, updates)`

A conditional (compare-and-set) write. The update lands only if the row identified by
`id` still matches every column in `predicate`; otherwise nothing is written. Use it to
make a read-then-write sequence safe against a concurrent writer without holding a
transaction open.

```typescript
interface ConditionalUpdateResult<T> {
  /** `true` only when a row matched the predicate and was updated. */
  matched: boolean;
  /** The updated row when `matched`, otherwise `null`. */
  row: T | null;
}
```

```typescript
// Claim a job only if nobody else has: status must still be 'pending'.
const claim = await ctx.data.Job.updateWhere(
  jobId,
  { status: 'pending' },
  { status: 'running', workerId },
);
if (!claim.matched) return; // someone else won the race
```

Notes:

- **It is optional on the interface.** Custom `DataService` adapters may omit it, so
  framework code that requires it probes first and fails closed — `@plumbus/chat`'s
  lease-based conversation store does exactly this and raises
  `chat.storage_unsupported` when the method is absent.
- A `null` in `predicate` matches SQL `IS NULL`, so you can condition on "not yet set".
- Tenant scoping applies exactly as it does for `update`.
- `createInMemoryRepository` in `@plumbus/core/testing` implements it with the same
  semantics, so tests exercise the real code path.

### `findMany`

`findMany(query?, options?)` returns all rows matching `query` (or all rows when omitted). Tenant scoping and access policies apply on tenant-scoped entities.

Use `findManyFields(query, fields, options?)` to fetch only the fields a read needs.
It is optional on the `Repository` type, like `updateWhere`, so custom repositories and mocks written before core 0.8.3 still compile; the framework's repositories always have it, so call it with `!`.
The repository selects these columns in SQL, before decoding rows, and infers
`Pick<T, K>[]` for the result:

```typescript
const documents = await ctx.data.Document.findManyFields!({ projectId }, ['id', 'summary'], {
  orderBy: 'createdAt',
  orderDir: 'asc',
});
// Large body fields never enter this read.
```

It takes the same `QueryOptions` as `findMany`, which keeps returning complete
records. Projection is a separate method so `findMany` stays non-generic: code that
calls `findMany` on a repository picked at runtime (`ctx.data[name]`, a union of
repository types) keeps type-checking. Empty or malformed field lists and
unknown database columns raise a validation error; they never fall back to all
fields. Duplicate fields are deduplicated. Filters, ordering and pagination may
reference unselected columns. Tenant/soft-delete predicates and encrypted-filter
guards remain unchanged; selected encrypted values are decrypted normally, and
omitted fields are not read or decrypted. Projection does not change the entity's
AI security classifications or grant any additional access.

The in-memory test repository validates search vector names, query length, NUL bytes and search modes using the same rules as PostgreSQL repositories. It projects after filtering, ordering and paging and
validates the selection's shape. Schema-less test repositories cannot validate
column existence; database repositories always validate against actual columns.
Custom repository implementations must implement the selection semantics before
being used for projected reads.

### `QueryOptions` (second arg to `findMany`)

`findMany(query?, options?)` accepts an optional `QueryOptions` second argument:

```typescript
interface QueryOptions {
  /** Max rows to return (1–100). Omit for no limit. */
  limit?: number;
  /** Number of rows to skip (default 0) */
  offset?: number;
  /** Column name or multi-column sort spec — validated against entity table columns */
  orderBy?: string | Array<{ column: string; dir?: 'asc' | 'desc' }>;
  /** Default sort direction (default 'desc') — applied to a string `orderBy`, and the fallback for array specs that omit `dir` */
  orderDir?: 'asc' | 'desc';
  /** Date range filters: { columnName: { gte?: Date, lte?: Date } } */
  dateFilters?: Record<string, { gte?: Date; lte?: Date }>;
  /** OR-of-ILIKE across the given entity fields for a free-text term */
  search?: { columns: string[]; term: string };
  /** Full-text search against a declared `entity.searchVectors` entry */
  textSearch?: { vector: string; query: string; mode?: 'websearch' | 'plain' | 'phrase' };
  /** field → allowed values (SQL IN). Empty arrays ignored */
  in?: Record<string, Array<string | number>>;
  /** field → value the row must NOT equal (SQL <>) */
  notEq?: Record<string, string | number>;
}
```

```typescript
const matches = await ctx.data.User.findMany(
  { status: "active" },
  {
    search: { columns: ["name", "email"], term: "alice" },
    in: { role: ["admin", "user"] },
    notEq: { status: "deleted" },
    orderBy: [{ column: "createdAt", dir: "desc" }],
    limit: 20,
  },
);
```

### `count(query?, options?)`

Returns the number of rows matching `query` (or all rows when omitted). Tenant scoping and access policies apply identically to `findMany`. Use this in preference to `(await findMany()).length` when you only need a number — `count` issues a SQL `SELECT COUNT(*)` instead of streaming rows.

```typescript
const total = await ctx.data.User.count();
const active = await ctx.data.User.count({ status: "active" });
```

### `aggregate(query?, options?)`

Compute `SUM` / `AVG` / `MIN` / `MAX` / `COUNT` / `COUNT(DISTINCT)` in the database, optionally with `GROUP BY`, instead of loading rows to reduce in memory. Filtering reuses the exact `findMany`/`count` semantics — the `query` equality argument plus `dateFilters`/`search`/`textSearch`/`in`/`notEq` — and tenant scoping, soft-delete, and encrypted-field guards all apply unchanged.

Without `groupBy`, returns exactly one grand-total row (even over zero matches, where `SUM` is `0`). With `groupBy`, returns one row per group that has matching records.

```typescript
type AggregateValue = string | number | boolean | Date | null;
type AggregateRow = Record<string, AggregateValue>;

interface AggregateOptions
  extends Pick<QueryOptions, 'dateFilters' | 'search' | 'textSearch' | 'in' | 'notEq'> {
  groupBy?: string | string[];
  sum?: string | string[];
  avg?: string | string[];
  min?: string | string[];
  max?: string | string[];
  count?: boolean;
  countDistinct?: string | string[];
  orderBy?: string | Array<{ column: string; dir?: 'asc' | 'desc' }>;
  orderDir?: 'asc' | 'desc';
  limit?: number; // clamped to 1–1000
}
```

Result rows key each `groupBy` column by its value, plus:

| Option | Result key | Type notes |
|--------|------------|------------|
| `count: true` | `count` | number |
| `sum: 'cost'` | `sum_cost` | number; empty set = `0` (an [exact decimal](../core-concepts/entities.md#exact-decimals): string, e.g. `'0.00'`) |
| `avg: 'cost'` | `avg_cost` | number or `null` over empty set (an exact decimal: string) |
| `min` / `max` | `min_<col>` / `max_<col>` | mirrors column type, or `null` over empty set |
| `countDistinct: 'provider'` | `countDistinct_provider` | number |

```typescript
// Grand total over a filtered scope — one row, even over zero matches:
const [totals] = await ctx.data.ProjectCostLedger.aggregate(
  { projectId },
  { dateFilters: { recordedAt: { gte: monthStart } }, sum: "cost", count: true },
);
totals.sum_cost; // number (empty scope = 0); totals.count // number

// GROUP BY with per-group aggregates, ordered by an aggregate, limited:
const byProvider = await ctx.data.ProjectCostLedger.aggregate(
  {},
  { groupBy: "provider", sum: "cost", count: true, orderBy: "sum_cost", orderDir: "desc", limit: 10 },
);
// → [{ provider: "openai", sum_cost: 41.2, count: 318 }, ...]

// COUNT(DISTINCT), min/max/avg also supported:
await ctx.data.WorkflowStep.aggregate({}, { countDistinct: "projectId" });
// → [{ countDistinct_projectId: 7 }]
```

`orderBy` may reference a group column or an aggregate alias (e.g. `"sum_cost"`); unknown names are ignored. Requesting neither a group column nor an aggregate function throws. Aggregating an `encrypted: true` field is rejected. Add a matching composite index (e.g. `indexes: [["projectId", "recordedAt"]]`) so grouped aggregates run as index scans.

The in-memory test repository (`createTestContext` / `createInMemoryRepository`) mirrors these semantics, so `aggregate()` is unit-testable without a database.

### Automatic Tenant Isolation

When an entity has `tenantScoped: true`, the repository automatically:

```
findMany() called
       │
       ▼
┌──────────────────┐
│ Check entity     │
│ tenantScoped?    │
└──────┬───────────┘
       │ yes
       ▼
┌──────────────────┐
│ Inject WHERE     │
│ tenant_id =      │
│ ctx.auth.tenantId│
└──────┬───────────┘
       │
       ▼
   Execute query
```

Cross-tenant access is prevented at the data layer — no capability can accidentally read another tenant's data.

## Drizzle query helpers

`@plumbus/core` re-exports common Drizzle operators for custom queries against `collectSchemas()` tables:

```typescript
import { and, gte, ilike } from "drizzle-orm";

await db
  .select()
  .from(schemas.orders)
  .where(and(gte(schemas.orders.createdAt, since), ilike(schemas.orders.notes, "%urgent%")));
```

`@plumbus/core` re-exports `gte`, `lte`, `like`, `ilike`, and `sql` for simple filters. For compound `where` clauses, import `and` / `or` / `ne` from `drizzle-orm` (already a transitive dependency of `@plumbus/core`).

Use these for ad hoc reporting or admin queries — routine entity access should go through `ctx.data` repositories.

## Schema Generation

Converts entity definitions into Drizzle ORM schemas:

```typescript
import { generateDrizzleSchema, generateSchemas } from "@plumbus/core";

// Single entity
const usersTable = generateDrizzleSchema(UserEntity);

// All entities
const tableMap = generateSchemas([UserEntity, OrderEntity, InvoiceEntity]);
```

### Field Type Mapping

| Plumbus Field | PostgreSQL Column | Drizzle Type |
|--------------|-------------------|-------------|
| `field.id()` | `TEXT PRIMARY KEY` | `text().primaryKey()` |
| `field.string()` | `TEXT` | `text()` |
| `field.number()` | `INTEGER` | `integer()` |
| `field.bigint()` | `BIGINT` | `bigint({ mode: 'number' })` |
| `field.decimal()` | `DOUBLE PRECISION` | `doublePrecision()` |
| `field.decimal({ precision, scale })` | `NUMERIC(precision, scale)` | `numeric()` |
| `field.boolean()` | `BOOLEAN` | `boolean()` |
| `field.timestamp()` | `TIMESTAMP` | `timestamp()` |
| `field.json()` | `JSONB` | `jsonb()` |
| `field.enum([...])` | `TEXT` | `text()` |
| `field.relation(...)` | `TEXT REFERENCES ...` | `text()` |

Tenant-scoped entities automatically receive a `tenant_id TEXT NOT NULL` column.

## Migrations

### Generate

Compares the discovered entities and extra schemas against the previous snapshot. An import failure in either directory stops generation before the diff.

```bash
plumbus migrate generate
```

Produces timestamped migration files in `drizzle/`.

### Apply

Applies all pending migrations in order:

```bash
plumbus migrate apply
```

Plumbus matches each journal entry to one history row using the SQL hash and the journal timestamp (`when`, stored as `created_at`). Creating, dropping and recreating the same index therefore runs both creation steps, even when the SQL is identical. Keep published timestamps and SQL unchanged. Exact hash and timestamp matches take priority across the entire journal. A remaining history row with a missing or changed timestamp counts once toward the earliest unmatched entry with identical SQL. A timestamp edit alone therefore cannot cause the same statement to run again. Reconciliation and rollback use the same matching rules.

If a repeated entry is missing before an already applied journal entry, `applyMigrations` raises a validation error naming the affected tags before executing any pending SQL. This protects later data changes from out-of-order replay. Use `readPendingMigrations` to inspect the gap. Only call `reconcileMigrationHistory` after independently verifying that the schema and data reflect the intended effects of every pending migration. It records all pending entries without executing their SQL.

Before executing, a preflight check detects if any pending migration would `CREATE TABLE` for a framework-managed table that already exists in the database. If drift is detected, the command fails with a structured error listing the conflicting tables and recovery steps. On execution failure, error messages include the migration tag, statement index, and SQL preview.

### Rollback

Rolls back the most recently applied migration:

```bash
plumbus migrate rollback
```

**Rollback is history-only.** It deletes the newest row from `drizzle.__drizzle_migrations` so `plumbus migrate apply` treats that migration as pending again. It does **not** execute reverse DDL — Drizzle generates no down-migrations, so tables, columns, and indexes the migration created remain in the database. Drop or restore them yourself when the schema itself has to change. The CLI prints a warning saying so, and `--json` output carries `"schemaReverted": false`.

When `public.__drizzle_migrations` exists, rollback allows deletion only if `drizzle` has more copies of that SQL hash and timestamp than `public`. Otherwise it raises a validation error before deletion because adoption would immediately restore the row. Plumbus leaves the legacy table unchanged.

Running against a database with no migration history (or no history table yet) reports `no_migrations` rather than failing.

### Programmatic API

```typescript
import { applyMigrations, rollbackLastMigration } from "@plumbus/core";

const result = await applyMigrations({ db, migrationsFolder: "./drizzle" });
// result: { applied: number, tags: string[] }

const rollback = await rollbackLastMigration({ db, migrationsFolder: "./drizzle" });
// rollback: {
//   status: 'rolled_back' | 'no_migrations',
//   rolledBack: string | null,  // tag when resolvable, else hash
//   tag: string | null,         // null when the migration file is gone
//   hash: string | null,        // sha256 recorded in the history table
// }
```

## collectSchemas

Collects all generated Drizzle schemas for use in ORM configuration. This includes both user-defined entity tables and all framework-internal tables (audit, event outbox, flow execution, RAG):

```typescript
import { collectSchemas } from "@plumbus/core";

const schemas = collectSchemas(entityRegistry);
// Includes: entity tables + audit_records, event_outbox, event_idempotency,
// event_dead_letter, flow_executions, flow_dead_letter, flow_schedules,
// documents, document_chunks
```

## Event Tables

The data layer also includes framework tables for the event/flow systems:

```typescript
import {
  outboxTable,          // Event outbox
  deadLetterTable,      // Failed events
  idempotencyTable,     // Event deduplication
  flowExecutionsTable,  // Flow state
  flowSchedulesTable,   // Cron schedules
  flowDeadLetterTable,  // Failed flows
  documentsTable,       // RAG documents
  documentChunksTable,  // RAG chunks
} from "@plumbus/core";
```

These tables are created automatically with `plumbus migrate apply`. **Do not create them manually** — the framework manages their lifecycle through generated migrations. Both `migrate apply` and `migrate push` include preflight drift detection that will fail fast if these tables are found with unexpected structure.

## Entity Type Generation

Running `plumbus generate` produces typed interfaces for all your entities, giving you compile-time type safety when accessing `ctx.data`:

```bash
plumbus generate
```

This creates `.plumbus/generated/entity-types.ts` containing:

1. **Record interfaces** — one per entity, mapping field names to TypeScript types
2. **Create/Update input types** — `{Name}CreateInput` (omits system fields) and `{Name}UpdateInput` (all fields optional) per entity
3. **`DataServiceMap`** — maps entity names to typed `Repository<T, TCreate, TUpdate>` instances

### Example Output

Given this entity definition:

```typescript
export const User = defineEntity({
  name: "User",
  fields: {
    id: field.id(),
    email: field.string({ required: true, unique: true }),
    name: field.string(),
    role: field.enum(["admin", "user"]),
    isActive: field.boolean(),
  },
  tenantScoped: true,
});
```

The generated file will contain:

```typescript
// Auto-generated by `plumbus generate` — do not edit

import type { Repository } from "@plumbus/core";

export interface UserRecord {
  id: string;
  email: string;
  name?: string;
  role?: "admin" | "user";
  isActive?: boolean;
  createdAt: Date;
  updatedAt: Date;
  tenantId: string;
}

export interface UserCreateInput {
  email: string;
  name?: string;
  role?: "admin" | "user";
  isActive?: boolean;
}

export interface UserUpdateInput {
  email?: string;
  name?: string;
  role?: "admin" | "user";
  isActive?: boolean;
}

export interface DataServiceMap {
  User: Repository<UserRecord, UserCreateInput, UserUpdateInput>;
}
```

### Field Type Mapping (TypeScript)

| Plumbus Field | TypeScript Type |
|--------------|----------------|
| `field.id()` | `string` |
| `field.string()` | `string` |
| `field.number()` | `number` |
| `field.bigint()` | `number` (safe integers) |
| `field.decimal()` | `number` |
| `field.decimal({ precision, scale })` | `string` |
| `field.boolean()` | `boolean` |
| `field.timestamp()` | `Date` |
| `field.json()` | `unknown` |
| `field.enum([...])` | Union of string literals |
| `field.relation(...)` | `string` |

### Auto-Added Fields

The generator mirrors the schema generator's behavior — these fields are automatically included in generated interfaces when not explicitly defined:

- `createdAt: Date` — always added
- `updatedAt: Date` — always added
- `tenantId: string` — added for `tenantScoped: true` entities

### PlumbusRegistry Type Augmentation

In addition to the standalone type files, `plumbus generate` produces a `.plumbus/generated/plumbus.d.ts` file that augments the `PlumbusRegistry` interface from `@plumbus/core`. This provides strict type safety for `ctx.data` (and other framework types) without any manual wiring:

```typescript
// Auto-generated by `plumbus generate` — do not edit
import type { Repository } from "@plumbus/core";
import type { UserRecord, UserCreateInput, UserUpdateInput } from "./entity-types.js";

declare module "@plumbus/core" {
  interface PlumbusRegistry {
    capabilityName: "getUser" | "createOrder";
    eventName: "user.created" | "order.completed";
    eventPayloads: {
      "user.created": { userId: string };
      "order.completed": { orderId: string; total: number };
    };
    flowName: "onboardUser";
    entities: {
      User: Repository<UserRecord, UserCreateInput, UserUpdateInput>;
    };
  }
}
```

The `plumbus generate` command automatically adds `.plumbus/generated` to your `tsconfig.json` `include` array, so this file is picked up by TypeScript. Once active, `ctx.data` only exposes entity names you've actually defined. Before generation, all types fall back to permissive defaults (`string` / `Record<string, Repository>`) for backward compatibility.

