# @plumbus/storage changelog

## 0.4.0-beta.1 — 2026-12-30 — retries without a download

Peer range unchanged. No migration.

- **A repeated `put()` is confirmed with the checksum the service verified**, without downloading the file again (`BackendObjectHead.checksumVerified`).
- In-memory storage keeps strings and byte arrays in memory.

## 0.4.0-beta.0 — 2026-12-28

First release on the beta line, the same as stable 0.3.0. Private, write-once object storage with SHA-256 references.

- `createS3ObjectStorage` (`@plumbus/storage/s3`): Amazon S3 and compatible services, one conditional, checksummed PUT per file, up to 5 GiB.
- `createMemoryObjectStorage`: the same rules in memory, for tests.
- `put`, `head`, `read` and `verify`; `copyObject` for restores; `assertWriteOnce` to check an S3-compatible service; `objectKey` for safe keys.
- Peer: `@plumbus/core` `>=0.9.0-beta.0 <0.10.0`.
