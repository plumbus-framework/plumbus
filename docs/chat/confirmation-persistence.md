# Confirmation persistence and migration

Pending chat actions are lease-committed with a session `revision` compare-and-set (CAS). The `/turn` route refuses a second turn while a `pending` or `confirming` action exists (HTTP 409 with `chat.pending_action_exists` or `chat.session_busy`). Expired `pending` rows are terminalized inline and the turn proceeds.

Confirmation executes the capability through `executeCapability` (access policy enforced) using the normalized stored input from the pending row — never client-supplied capability name or input.

## Ownership: user, tenant and chat

A pending action belongs to the caller whose session proposed it: the session's `userId`, its `tenantId`, and its `chatName` must all match the caller (`owner.userId`, `owner.tenantId`) and the route's chat. `ChatConversationStore.inspectSession` (with a scope), `peekPending`, `claimPending` and `rejectPending` compare all three before they read or change a pending row, as do the pre-turn live-pending check and the `chatConfirmAction` capability. A miss looks exactly like a missing action: `/confirm` answers 404 `chat.action_not_found`, and the pre-turn check reports no pending action. Missing, `null` and `''` tenant ids all mean "no tenant", so a session stored without a tenant matches only a caller without one. The comparison holds even where the repository does not filter by tenant (a `tenantScoped: false` chat with `requestContext.dependencies: 'route-config'`): the same user confirming or rejecting from another tenant is refused. Custom stores compare `owner.tenantId` the same way; `createInMemoryChatConversationStore` takes an optional `tenantId` per seeded session.

`createSession` stores the caller's tenant (`ctx.auth.tenantId`) when `tenantId` is not passed — the tenant a tenant-scoped repository stamps on the row anyway.

## Entity migration order

After updating `@plumbus/chat` entity definitions, regenerate schema and run migrations in your app:

1. **`ChatSession`** gains `revision INTEGER NOT NULL DEFAULT 0`, `lease_token TEXT`, `lease_expires_at TIMESTAMPTZ`. The `DEFAULT 0` backfills existing rows; no manual backfill needed.

2. **`ChatTurn`** gains `logical_turn_id TEXT`, `continuation_of_turn_id TEXT`, `tools_executed JSONB`, then the **unique** index `chat_turn_session_id_ordinal_idx`. Generated DDL adds the columns first. The unique index assumes `(session_id, ordinal)` is already unique (assigned by `appendTurn` from `existing.length`), which holds for most tables. **Caveat:** the old ordinal allocation is racy under concurrency (read-max-plus-insert; see [design/session-entities.md](./design/session-entities.md)), so a pre-existing high-concurrency table may already hold duplicate `(session_id, ordinal)` rows — the index build then **fails**. Run a dedupe / verification query (e.g. `SELECT session_id, ordinal, count(*) FROM chat_turn GROUP BY 1, 2 HAVING count(*) > 1`) to confirm there are no duplicates before migrating.

3. **`ChatPendingAction`** is a transient (≤15 min TTL) table: `schema_hash` is **retained** (nullable, superseded — not renamed or dropped), and `input_schema_hash` + `tool_binding_hash` are **added** as `NOT NULL DEFAULT ''`. This is an additive `ADD COLUMN` migration — no rename, no drop, no backfill. `status` gains `confirming` / `failed` / `indeterminate`, and `version` / `expected_session_revision` / `attempt_id` / `claimed_at` / `execution_started_at` / `completed_at` / `resume_payload` / `confirmation_projection` are added. Regenerate with `plumbus migrate` after `plumbus generate`; no data migration is required for rows that will expire.

## Storage requirements

`ChatConversationStore` requires `Repository.updateWhere` on `ChatSession` and `ChatPendingAction`. Adapters without conditional writes fail closed on the first turn/confirmation with `chat.storage_unsupported` (the check runs in the turn/confirm handlers, not at server boot).
