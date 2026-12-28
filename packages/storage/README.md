# @plumbus/storage

> **Keep the original file behind a number, a decision or an AI answer, and prove later that it has not changed.** Optional add-on for [Plumbus](https://github.com/plumbus-framework/plumbus) apps, on S3 or a compatible service.

[![npm](https://img.shields.io/npm/v/@plumbus/storage.svg)](https://www.npmjs.com/package/@plumbus/storage)
[![peer: @plumbus/core >=0.9.0-beta.0 <0.10.0](https://img.shields.io/badge/peer-%40plumbus%2Fcore%20%3E%3D0.9.0--beta.0%20%3C0.10.0-blue)](https://www.npmjs.com/package/@plumbus/core)

```bash
pnpm add @plumbus/storage
```

## Why you would use it

Your app reads a company's annual report and records "revenue: €4.2 million". A year later someone asks where that number came from. The website has replaced the PDF since, or a colleague uploaded a corrected one under the same name. You can no longer show what your app actually read.

`@plumbus/storage` keeps the file your app read, exactly as it was. When the file is saved you get back a small **reference**: its key, size and SHA-256 checksum (a fingerprint that changes if a single byte does). Keep that reference next to the number in your database. Later you can open the same file again and check that it has not changed.

**Use it for files that back something up:**

- documents an AI answer or an extracted value came from
- signed contracts and invoices
- a report or export exactly as it was sent to a customer
- raw responses from another service, kept to explain a decision

**Do not use it for:**

| You need | Use instead |
|---|---|
| Files people edit or replace, such as a profile picture | Your own S3 code; nothing here can be overwritten |
| Public files, such as website images | A CDN or a public bucket; there are no public links here |
| To list, search or delete files | Keep a list in your database; delete with the bucket's lifecycle rules |
| Text to search or feed to a model | Plumbus RAG, or an entity |
| Caches and temporary files | A cache; every file here stays |
| Personal documents you must delete on request | Storage with a delete; this package has none |

You do not need this package to run Plumbus. No other package uses it.

## Example: keep the source of a number

Save the file first, then the record that depends on it:

```typescript
import { objectKey } from "@plumbus/storage";
import { createS3ObjectStorage } from "@plumbus/storage/s3";

const storage = createS3ObjectStorage({ bucket: "acme-documents", region: "eu-central-1" });

// In the capability that reads the report:
const source = await storage.put(objectKey(ctx.auth.tenantId, "reports", reportId), pdf, {
  contentType: "application/pdf",
});
await ctx.data.Finding.create({ label: "revenue", value: "4200000", source });
```

`source` is `{ key, size, sha256, contentType, created }`. Here it goes into a `field.json()` of the `Finding` entity.

A year later, in the capability that answers "where did this come from?":

```typescript
const finding = await ctx.data.Finding.findById(findingId); // only this tenant's

const { valid } = await storage.verify(finding.source); // false if the file was changed
for await (const chunk of storage.read(finding.source)) response.write(chunk);
```

In tests, use `createMemoryObjectStorage()` instead. It follows the same rules without S3.

## Why not call S3 directly?

You can. These are the parts that are easy to get wrong, and that this package does for you:

- **Nothing is overwritten.** When two uploads use the same key, one wins and the other gets `ObjectExistsError`. Plain S3 keeps the last one without a word.
- **Retrying is safe.** Saving the same content again returns the stored reference with `created: false`.
- **No half files.** A failed, cancelled or oversized upload stores nothing.
- **Damage is noticed.** The checksum is checked when the file arrives and again at the end of every `read`.
- **Tenants stay apart.** `objectKey` encodes each part, so a file name such as `../other-tenant/x` cannot reach another tenant's files.
- **Files stay private.** The package never creates a public link. Files are as private as the bucket.

**What it does not do:** it cannot stop someone with admin access to the bucket from changing or deleting a file. `verify` then tells you that a file was changed, as long as the reference in your database is intact. If the law requires that nobody can delete a file, also turn on [S3 Object Lock](https://docs.aws.amazon.com/AmazonS3/latest/userguide/object-lock.html).

## Agent recipes

| File | Read it when |
|---|---|
| [`instructions/README.md`](./instructions/README.md) | Starting point and critical rules |
| [`instructions/framework.md`](./instructions/framework.md) | Package boundary, exports, wiring |
| [`instructions/testing.md`](./instructions/testing.md) | Testing with the in-memory provider |

Full documentation: [docs/storage](../../docs/storage/README.md).

## The Plumbus ecosystem

`@plumbus/storage` is one package in the Plumbus framework. For the full list of packages and when to use each, see the [Plumbus monorepo README](https://github.com/plumbus-framework/plumbus#packages).
