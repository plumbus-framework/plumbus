# @plumbus/storage changelog

## 0.3.1 — 2026-12-30

- Exported `BackendObjectHead` (`checksumVerified?: boolean`) so backends with server-verified whole-object SHA-256 digests (including S3 non-composite `ChecksumSHA256` and in-memory storage) can confirm idempotent `put()` retries without downloading and re-hashing the stored object.
- Kept in-memory `string` and `Uint8Array` bodies in RAM without temp-file spooling above 8 MiB and hoisted `AbortSignal` listener management across streamed chunks.

## 0.3.0 — 2026-12-28

First release. Private, write-once object storage with SHA-256 references.

- `createS3ObjectStorage` (`@plumbus/storage/s3`): Amazon S3 and compatible services, one conditional, checksummed PUT per file, up to 5 GiB.
- `createMemoryObjectStorage`: the same rules in memory, for tests.
- `put`, `head`, `read` and `verify`; `copyObject` for restores; `assertWriteOnce` to check an S3-compatible service; `objectKey` for safe keys.
- Peer: `@plumbus/core` `0.8.x`.
