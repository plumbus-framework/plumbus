# Entities

Entities are the **data models** of a Plumbus application. Each entity defines typed fields with classification, retention, and relation metadata.

## Defining an Entity

```typescript
import { defineEntity, field } from "@plumbus/core";

export const Customer = defineEntity({
  name: "Customer",
  description: "A customer account",
  tenantScoped: true,
  fields: {
    id: field.id(),
    name: field.string({ classification: "personal" }),
    email: field.string({ classification: "personal", maskedInLogs: true }),
    phone: field.string({ classification: "sensitive", optional: true }),
    tier: field.enum(["free", "pro", "enterprise"]),
    metadata: field.json({ optional: true }),
    isActive: field.boolean({ default: true }),
    createdAt: field.timestamp({ default: () => new Date() }),
    updatedAt: field.timestamp({ default: () => new Date() }),
  },
});
```

## Field Types

| Field Type | Function | TypeScript Type | Notes |
|-----------|---------|-----------------|-------|
| `id` | `field.id()` | `string` | Auto-generated unique identifier |
| `string` | `field.string()` | `string` | Text data |
| `number` | `field.number()` | `number` | 32-bit integer (PostgreSQL `integer`, up to 2,147,483,647) |
| `number` (64-bit) | `field.bigint()` | `number` | 64-bit integer (PostgreSQL `bigint`), safe integers up to 2^53 − 1. Use for money in minor units and totals (core 0.7.7+) |
| `decimal` (exact) | `field.decimal({ precision, scale })` | `string` | Exact PostgreSQL `NUMERIC(precision, scale)` for prices, rates and quantities (core 0.8.12+). See [Exact decimals](#exact-decimals) |
| `decimal` | `field.decimal()` | `number` | Floating point (PostgreSQL `double precision`) — never use for money |
| `boolean` | `field.boolean()` | `boolean` | True/false |
| `timestamp` | `field.timestamp()` | `Date` | Date/time values |
| `json` | `field.json()` | `Record<string, unknown>` | Arbitrary JSON |
| `enum` | `field.enum(values)` | Union type | Constrained string values; pass values as the first positional argument |
| `relation` | `field.relation()` | `string` | Foreign key reference (see [Relations](#relations)) |

### Exact decimals

`field.decimal({ precision: 18, scale: 2 })` stores `NUMERIC(18,2)`: 18 digits, 2 of them after the point. Values are **strings** everywhere, because a JavaScript number loses digits (`9007199254740993.01` becomes `9007199254740994`).

```typescript
fields: {
  unitPrice: field.decimal({ precision: 18, scale: 6, required: true }),
}

await ctx.data.Item.create({ unitPrice: "0.000125" });
```

- A value that does not fit is refused with a validation error, never rounded: `NUMERIC(5,2)` takes `"999.99"` and refuses `"1000.00"`, `"1.001"` and the number `1.5`. Values come back with the full scale (`"1.5"` → `"1.50"`).
- Sorting, paging, `min`, `max` and `sum` are exact, and `sum_*` / `avg_*` are strings. An average that does not end (1/3) is rounded by PostgreSQL to at least 16 significant digits. In-memory decimal comparisons (`compareDecimals`) use a zero-allocation single-pass ASCII path, and exact sums (`sumDecimals` / `averageDecimals`) accumulate small scaled values in safe integers with exact `BigInt` flushes before exceeding safe-integer bounds.
- In capability inputs and outputs use `decimalString({ precision: 18, scale: 2 })`, a Zod string for the plain form of what the column holds (`"7.5"`, not `"007.50"` or `"7.500"` with scale 2, which the repository accepts and normalizes). MCP tools and generated types show a string.
- The field cannot be `encrypted`. The framework has no decimal arithmetic; use a library of your choice.

`field.decimal()` without options is unchanged and causes no migration. Changing an existing field to an exact one does, and PostgreSQL rounds the stored values once while converting.

## Field Options

All field constructors accept the same `BaseFieldOptions`:

```typescript
field.string({
  classification: "personal",  // Data classification level
  maskedInLogs: true,          // Redact in structured logs
  optional: true,              // Allow undefined on input
  nullable: true,              // Allow null in the stored column
  required: true,              // Validation guard — input must be present
  unique: true,                // Add a UNIQUE constraint at the column level
  default: "unknown",          // Default value (literal or `() => value` factory)
  encrypted: true,             // Mark as application-layer encrypted (governance signal)
})
```

For `enum`, pass the values positionally:

```typescript
field.enum(["free", "pro", "enterprise"], { default: "free" })
```

## Data Classification

Every field that contains user data should declare a classification level:

```
┌─────────────────────────────────────────────────────────────┐
│  Classification Levels (from least to most restricted)      │
│                                                             │
│  public       → Safe to expose in APIs, logs, exports       │
│  internal     → Internal use only, not for end users        │
│  personal     → Personally identifiable information (PII)   │
│  sensitive    → Financial, health, or legal data            │
│  highly_sensitive → Passwords, tokens, encryption keys      │
└─────────────────────────────────────────────────────────────┘
```

Governance rules automatically check for:
- Missing classification on fields that contain user data
- Sensitive data exposed in API outputs
- Personal data logged without masking
- Sensitive data stored without encryption flag

## Tenant Isolation

```typescript
defineEntity({
  name: "Order",
  tenantScoped: true,  // ← Enables automatic tenant isolation
  // ...
});
```

When `tenantScoped: true`:
- All queries automatically filter by `ctx.auth.tenantId`
- Cross-tenant access is prevented at the data layer
- Governance warns if related entities have inconsistent scoping

## Relations

```typescript
defineEntity({
  name: "Order",
  fields: {
    id: field.id(),
    customerId: field.relation({ entity: "Customer", type: "many-to-one" }),
    // ...
  },
});
```

`field.relation` takes a config object with:

- `entity` (required) — name of the related entity.
- `type` (required) — one of `"one-to-one"`, `"one-to-many"`, `"many-to-one"`, `"many-to-many"`.
- `optional?: boolean` — relation is nullable.
- `classification?: FieldClassification` — propagates to the FK column.

The column on this entity holds the foreign key for `one-to-one` and `many-to-one`. Reverse-side relations (`one-to-many`, `many-to-many`) are derived for query convenience but don't add a column to this entity.

## Repository Operations

Entities get auto-generated repositories accessible via `ctx.data`:

```typescript
handler: async (ctx, input) => {
  // Create
  const user = await ctx.data.User.create({ name: "Alice", email: "alice@test.com" });

  // Read
  const found = await ctx.data.User.findById(user.id);
  const all = await ctx.data.User.findMany();                       // all rows
  const active = await ctx.data.User.findMany({ status: "active" }); // filter by field
  const byEmail = await ctx.data.User.findMany({ email: "alice@test.com" });
  const total = await ctx.data.User.count();

  // Aggregate (SUM / GROUP BY / DISTINCT in SQL — not fetch-all-then-reduce)
  const [totals] = await ctx.data.Order.aggregate(
    { status: "completed" },
    { sum: "total", count: true },
  );
  const byCustomer = await ctx.data.Order.aggregate(
    {},
    { groupBy: "customerId", sum: "total", orderBy: "sum_total", limit: 10 },
  );

  // Update
  await ctx.data.User.update(user.id, { name: "Alice Updated" });

  // Delete
  await ctx.data.User.delete(user.id);
}
```

For totals, averages, grouped rollups, or `COUNT(DISTINCT)`, use `aggregate()` instead of loading rows with `findMany` and reducing in memory. Filtering matches `findMany`/`count` (tenant scoping, soft-delete, and encrypted-field guards all apply). See [Data Layer → aggregate](../sdk-reference/data-layer.md#aggregatequery-options).

## Indexes and Full-Text Search

Entities can declare B-tree, GIN, GiST, and Hash indexes with allowlisted PostgreSQL operator classes and structured partial-index predicates (`where`), as well as declarative full-text search vectors (`searchVectors`):

```typescript
export const Article = defineEntity({
  name: "Article",
  tenantScoped: true,
  fields: {
    id: field.id(),
    slug: field.string({ required: true }),
    title: field.string({ required: true }),
    body: field.string({ nullable: true }),
    metadata: field.json({ nullable: true }),
    deletedAt: field.timestamp({ nullable: true }),
  },
  indexes: [
    ["createdAt"],                                                        // plain B-tree
    { columns: ["body"], method: "gin", opclass: "gin_trgm_ops" },        // trigram index for ILIKE `search`
    { columns: ["metadata"], method: "gin", opclass: "jsonb_path_ops" },  // JSONB containment
    { columns: ["slug"], unique: true, where: { deletedAt: null } },      // soft-delete partial unique index
  ],
  searchVectors: {
    content: {
      config: "english",
      columns: [{ field: "title", weight: "A" }, "body"],
    },
  },
});
```

- **Trigram indexes (`pg_trgm`)**: `plumbus migrate generate` prepends `CREATE EXTENSION IF NOT EXISTS "pg_trgm";` and `plumbus migrate push` ensures it before pushing. On managed PostgreSQL instances where the app role cannot create extensions, pre-install `pg_trgm` with a privileged role (`plumbus doctor` checks extension availability).
- **Full-text search (`searchVectors` + `textSearch`)**: each vector creates a hashed GIN expression index (`<table>_<vector>_fts_<hash8>`) with no synthetic table column, so `SELECT *`, `.returning()`, and generated entity types stay untouched. Query with `textSearch` in `findMany`, `findManyFields`, `count`, or `aggregate`:

```typescript
const hits = await ctx.data.Article.findMany(
  {},
  {
    textSearch: { vector: "content", query: 'postgres "full text" -draft', mode: "websearch" },
    limit: 20,
  },
);
```

- **Ranking**: omitting `orderBy` orders by `ts_rank(...) DESC, id ASC` (`ts_rank` recomputes `to_tsvector` per matched row; pass `orderBy` to skip it).
- **Index naming:** plain B-tree indexes without `opclass`/`where` use explicit `name` verbatim. Non-btree, opclass, or partial indexes append `_<hash8>` to the base name (so `name` has up to 54 usable bytes under PostgreSQL's 63-byte limit) so `plumbus migrate push` detects `where`/`opclass` edits. Similarly, `searchVectors` entries accept `indexName` (up to 49 usable bytes) to emit `<indexName>_fts_<hash8>`.
- **Guards & operational caveats**: `encrypted: true` fields are rejected from trigram/pattern indexes and `searchVectors`. PostgreSQL caps a single `tsvector` at 1 MB (chunk or use RAG for multi-MB blobs), negation-only queries (`-term`) cannot use the GIN index, and generated `CREATE INDEX` statements are non-concurrent.
- **In-memory testing**: pass `entities: [Article]` to `createTestContext()` to enable deterministic `simple`-style `textSearch` (`websearch`, `plain`, `phrase`, weights). For non-`simple` configs (e.g. `"english"`), in-memory tests only verify exact-token/boolean/phrase/weight logic — stemming and stop words are PostgreSQL-specific and must be verified against PostgreSQL.

## Database Schema Generation

Entities are compiled into Drizzle ORM schemas:

```bash
# Generate migration from entity changes
plumbus migrate generate

# Apply pending migrations
plumbus migrate apply

# Rollback last migration
plumbus migrate rollback
```

## File Convention

```
app/entities/
├── customer.entity.ts
├── order.entity.ts
└── invoice-line.entity.ts
```

Entity files follow the `{kebab-name}.entity.ts` naming convention.

## Type Generation

Run `plumbus generate` to produce typed TypeScript interfaces for all your entities:

```bash
plumbus generate
```

This creates `.plumbus/generated/entity-types.ts` with:

- A **Record interface** per entity (e.g. `UserRecord`) mapping fields to TypeScript types
- A **CreateInput interface** per entity (e.g. `UserCreateInput`) that omits system fields (`id`, `createdAt`, `updatedAt`, `tenantId`)
- An **UpdateInput interface** per entity (e.g. `UserUpdateInput`) with all non-system fields optional
- A `DataServiceMap` interface mapping entity names to `Repository<T, TCreate, TUpdate>` for typed `ctx.data` access

After generation, calls like `ctx.data.User.create({ ... })` and `ctx.data.User.update(id, { ... })` are type-checked against the entity's fields.

See [Data Layer → Entity Type Generation](../sdk-reference/data-layer.md#entity-type-generation) for details.

---

## SDK reference

For every `defineEntity` option — `domain`, `tags`, `owner`, `indexes`, `retention`, the full `BaseFieldOptions` shape, every field constructor — see [SDK Reference → defineEntity](../sdk-reference/define-functions.md#defineentity) and [SDK Reference → Data Layer](../sdk-reference/data-layer.md). This page covers the common case; the reference is exhaustive.

