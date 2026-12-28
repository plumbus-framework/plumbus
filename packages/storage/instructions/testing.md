# Testing with @plumbus/storage

Use `createMemoryObjectStorage()`. It follows the same rules as S3: write-once, size limit, checksums, all or nothing.

```typescript
import { createMemoryObjectStorage, ObjectExistsError } from "@plumbus/storage";

const storage = createMemoryObjectStorage({ maxBytes: 1_000 });
const reference = await storage.put("t-1/doc", "content");

await expect(storage.put("t-1/doc", "other")).rejects.toBeInstanceOf(ObjectExistsError);
expect(await storage.verify(reference)).toMatchObject({ valid: true });
```

- Create a new storage for each test; nothing can be deleted.
- Test the failure paths your code handles: a taken key, a missing file, a file over the limit.
- Against a real S3-compatible service, call `await assertWriteOnce(storage)` once. It leaves one small file.
