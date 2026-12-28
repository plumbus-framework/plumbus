# @plumbus/storage

> **Private, write-once files for [Plumbus](https://github.com/plumbus-framework/plumbus) apps.** Store the original bytes once, keep a reference with a SHA-256 checksum in your database, and prove later that they are unchanged.

[![npm](https://img.shields.io/npm/v/@plumbus/storage.svg)](https://www.npmjs.com/package/@plumbus/storage)
[![peer: @plumbus/core >=0.9.0-beta.0 <0.10.0](https://img.shields.io/badge/peer-%40plumbus%2Fcore%20%3E%3D0.9.0--beta.0%20%3C0.10.0-blue)](https://www.npmjs.com/package/@plumbus/core)

```bash
pnpm add @plumbus/storage
```

```typescript
import { objectKey } from "@plumbus/storage";
import { createS3ObjectStorage } from "@plumbus/storage/s3";

const storage = createS3ObjectStorage({ bucket: "acme-documents", region: "eu-central-1" });

const document = await storage.put(objectKey(tenantId, "filings", fileName), stream, {
  contentType: "application/pdf",
});
// { key, size, sha256, contentType, created } — keep this in an entity

for await (const chunk of storage.read(document)) response.write(chunk);
await storage.verify(document); // { valid: true, actual: { size, sha256 } }
```

## What it guarantees

- **Written once.** A key is never overwritten. Two simultaneous writers: one wins, the other gets `ObjectExistsError`. Writing the same content again returns the stored reference with `created: false`, so a retry is safe.
- **Whole or not at all.** A failed, cancelled or oversized upload stores nothing.
- **Checked.** SHA-256 is computed while receiving, checked by S3 on arrival, and compared again at the end of every `read`.
- **Private.** No public URLs, no ACLs. Files are as private as the bucket.

There is no delete, on purpose: retention belongs in bucket lifecycle rules.

## Agent recipes

| File | Read it when |
|---|---|
| [`instructions/README.md`](./instructions/README.md) | Starting point and critical rules |
| [`instructions/framework.md`](./instructions/framework.md) | Package boundary, exports, wiring |
| [`instructions/testing.md`](./instructions/testing.md) | Testing with the in-memory provider |

Full documentation: [docs/storage](../../docs/storage/README.md).

## The Plumbus ecosystem

`@plumbus/storage` is one package in the Plumbus framework. For the full list of packages and when to use each, see the [Plumbus monorepo README](https://github.com/plumbus-framework/plumbus#packages).
