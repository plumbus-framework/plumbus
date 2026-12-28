# @plumbus/storage changelog

## 0.3.0 — 2026-12-28

First release. Private, write-once object storage with SHA-256 references.

- `createS3ObjectStorage` (`@plumbus/storage/s3`): Amazon S3 and compatible services, one conditional, checksummed PUT per file, up to 5 GiB.
- `createMemoryObjectStorage`: the same rules in memory, for tests.
- `put`, `head`, `read` and `verify`; `copyObject` for restores; `assertWriteOnce` to check an S3-compatible service; `objectKey` for safe keys.
- Peer: `@plumbus/core` `0.8.x`.
