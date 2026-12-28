# @plumbus/storage — agent instructions

| File | Read it when |
|---|---|
| [framework.md](./framework.md) | Adding file storage, wiring S3, choosing keys |
| [testing.md](./testing.md) | Testing code that stores or reads files |

## Critical rules

- Store and read files inside capabilities. Check access there: the storage does not know about users or tenants.
- Build keys with `objectKey(tenantId, …)`. Never put a user-supplied name into a key directly.
- Save the returned reference (`key`, `size`, `sha256`, `contentType`) in an entity. Upload first, then write the record.
- Never work around write-once. A new version of a file is a new key.
- Do not act on streamed content before the iteration has ended; the checksum is checked last.
- Declare `effects.external: ['s3']` on capabilities that upload. They then run outside a database transaction.

Package overview: [README](../README.md).
