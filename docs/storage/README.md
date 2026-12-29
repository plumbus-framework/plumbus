# Object storage

`@plumbus/storage` keeps files private and unchanged: source documents, exports, evidence. Optional; install it when the app must show later which bytes a conclusion came from.

```bash
pnpm add @plumbus/storage
```

It is not a file manager. There is no overwrite, no delete, no listing and no public URL. The governed prompt and policy text of the framework is stored elsewhere and does not use it.

## Four operations

| Call | Result |
|---|---|
| `put(key, body, { contentType, sha256, signal })` | Stores bytes, a string or a stream. Returns `{ key, size, sha256, contentType, created }`. |
| `head(key)` | The same details, or `null`. |
| `read(reference \| key, { signal })` | The content as an async iterable. |
| `verify(reference)` | `{ valid, actual: { size, sha256 } }` after reading the whole file. |

Keep the reference in your database, in the same transaction as the record that needs the file. Upload first: a file without a record is harmless, a record without a file is not.

**`read` checks at the end.** The checksum is known only after the last byte; on a difference the iteration throws `ObjectChecksumError`. Do not act on the content before the iteration has finished.

## Keys

Build keys with `objectKey(tenantId, "filings", fileName)`. It encodes each part, so a name containing `/` or `..` cannot reach another tenant's files. The storage does not know about tenants: check access in the capability before you read.

## S3

```typescript
import { createS3ObjectStorage } from "@plumbus/storage/s3";

const storage = createS3ObjectStorage({
  bucket: "acme-documents",
  prefix: "production/",
  region: "eu-central-1",
  maxBytes: 50 * 1024 * 1024, // default 100 MiB, at most 5 GiB
  serverSideEncryption: "aws:kms",
  kmsKeyId: "…",
});
```

- Credentials come from the AWS chain unless you pass `credentials` or a `client`. The role needs `s3:PutObject` and `s3:GetObject` on the prefix, and `s3:ListBucket` on the bucket so that a missing file is reported as missing.
- Keep **S3 Block Public Access** on. The package never sets an ACL.
- Streaming uploads over 8 MiB are written to a temporary file first, because size and checksum must be known before the upload. Set `spoolDirectory` to choose where. `string` and `Uint8Array` bodies stay in memory without disk spooling (note that a `Uint8Array` is copied once up to `maxBytes` so caller mutations cannot invalidate the computed digest).
- **Other services:** pass `endpoint` and `forcePathStyle`. Write-once relies on `If-None-Match: *`. Run `await assertWriteOnce(storage)` once: it fails on a service that ignores the condition and would overwrite silently.
- Throttling, server errors and dropped connections are retried, five attempts in all. When retrying the same content on a taken key, if `head()` returns a backend-verified whole-object SHA-256 (such as S3's non-composite `ChecksumSHA256`), the retry trusts that digest without re-reading the stored bytes (use `verify()` to force a full byte read-back); otherwise the stored file is read once to confirm it.

## Restore or move

`copyObject(reference, from, to)` copies one file and checks its content on the way. References do not contain the bucket or the prefix, so the ones in your database stay valid.

## Errors

| Error | When |
|---|---|
| `ObjectExistsError` (`conflict`) | The key holds other content |
| `ObjectNotFoundError` (`notFound`) | No such file |
| `ObjectTooLargeError`, `InvalidObjectKeyError` (`validation`) | Refused; nothing was stored |
| `ObjectChecksumError` (`validation`) | The content is not what was expected: an upload that does not match its `sha256` (nothing was stored), or a stored file that changed |
| `ObjectStorageError` (`internal`) | Configuration, or a file this package did not write |

## Another provider

Implement `ObjectStorageBackend` (`create`, `head`, `open`) and pass it to `createObjectStorage`; keys, limits and checksums are handled for you. `create` must be atomic and must refuse a taken key. `head` returns `BackendObjectHead`, which may optionally set `checksumVerified: true` **only** when both `sha256` and `size` come from the backend's own server-verified whole-object digest (never mutable user metadata or composite multipart checksums) so idempotent `put` retries can skip full read-back.
