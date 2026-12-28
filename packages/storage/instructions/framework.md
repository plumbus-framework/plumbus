# @plumbus/storage — framework guide

**Purpose:** private, write-once files with a SHA-256 reference. Use it when the original bytes must be kept and proven unchanged. Do not use it for caches, user-editable files, or public assets.

**Install:** `pnpm add @plumbus/storage`. Peer: `@plumbus/core` `">=0.9.0-beta.0 <0.10.0"`. The AWS SDK comes with it; never add it to the app.

## Exports

| From | Exports |
|---|---|
| `@plumbus/storage` | `createMemoryObjectStorage`, `createObjectStorage`, `objectKey`, `copyObject`, `assertWriteOnce`, the error classes, `ObjectStorage`, `ObjectReference` |
| `@plumbus/storage/s3` | `createS3ObjectStorage` |

There are no CLI commands.

## Quick start

```typescript
// app/lib/storage.ts
import { createMemoryObjectStorage, type ObjectStorage } from "@plumbus/storage";
import { createS3ObjectStorage } from "@plumbus/storage/s3";

export const storage: ObjectStorage = process.env.DOCUMENTS_BUCKET
  ? createS3ObjectStorage({ bucket: process.env.DOCUMENTS_BUCKET })
  : createMemoryObjectStorage();
```

```typescript
// app/entities/document.ts
export const Document = defineEntity({
  name: "Document",
  description: "A stored source document",
  tenantScoped: true,
  fields: {
    id: field.id(),
    storageKey: field.string({ required: true, unique: true }),
    size: field.bigint({ required: true }),
    sha256: field.string({ required: true }),
    contentType: field.string({ required: true }),
  },
});
```

A capability uploads with `storage.put(objectKey(ctx.auth.tenantId, "documents", id), body)` and then creates the `Document`. Reading starts with `ctx.data.Document.findById`, which applies the tenant rule, and continues with `storage.read`.

Business logic stays in capabilities and `ctx.*`; this package is only the adapter.

Docs: `docs/storage/README.md` in the Plumbus monorepo.
