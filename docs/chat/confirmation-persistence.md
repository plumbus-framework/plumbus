# Confirmation persistence and migration

Pending chat actions are lease-committed with a session `revision` compare-and-set (CAS). The `/turn` route refuses a second turn while a `pending` or `confirming` action exists (HTTP 409 with `chat.pending_action_exists` or `chat.session_busy`). Both `checkLivePending` and `ChatConversationStore.inspectSession` fetch active `confirming` and `pending` rows in a single merged query (`in: { status: ['confirming', 'pending'] }`), checking `confirming` rows before `pending` rows and conditionally retiring expired `pending` rows (`updateWhere({ status: 'pending' })`) with bounded concurrency so a concurrent claim transitioning `pending` → `confirming` is never overwritten.

The server stores `resumePayload.proposalKind` in the existing JSON field. An `action` records a decision only. A `tool` confirmed over HTTP runs through `executeCapability` with access checks and resumes the answer. Removing a tool from the active list before confirmation returns `409 chat.binding_changed`. Older v1 payloads need no migration. Only provider-native proposals used a positive `counters.toolRoundsUsed` value, so zero rounds means decision-only.

Send the proposal's `inputSchemaHash` with the HTTP decision. `schemaHash` is a legacy event alias. A successful tool confirmation requests one answer with tools disabled, so that continuation cannot propose another action.

Both paths store normalized capability input. The result must survive JSON serialization and a second parse through the same Zod schema unchanged. Stable defaults and coercions work. A date coerced from an ISO string is stored as ISO text and parsed back into a date on confirmation. Optional object fields set to `undefined` are omitted. Values such as `NaN` that lose information on serialization are rejected. A transform that converts units again on every parse or changes the field to an incompatible type produces `chat.tool_arguments_invalid` before a proposal is saved. At confirmation the live validator must still produce the reviewed value before the action is accepted or the tool handler runs. Clients cannot supply replacement input or select the proposal kind.

When Chat cannot prepare a provider-native tool proposal, it emits `tool.failed`
and records the call as `not_executed` with the failure code. The assistant row
retains the tokens and cost of the scope and tool calls already made. A proposal
that fails normalization creates no pending action and its usage still counts
toward the turn budget.

When `chat.chatConfirmAction` executes a confirmed tool inside a transaction, [nested transaction rules](../architecture/execution-lifecycle.md#nested-capability-invocation) still apply. A transactional tool shares the confirmation transaction. If it invokes an external child with an idempotency key, the child's successful writes and stored result survive a later confirmation rollback. Reuse the same key on retry.

## Message retention

New proposals require a durable session with server-owned message content. The resume payload can include user messages, history, tool exchanges and answer prompt input. With `messageContent: 'client'`, legacy action requests emit a `notice` and confirm-mode tools emit `tool.failed`, both with `chat.storage_unsupported`. Neither creates a pending action or executes the requested capability. Ordinary turn metadata, including tool usage and cost, is still recorded.

A pending action created before an upgrade or a switch to client mode can finish. The client receives the answer, but the continuation row has empty content and no argument previews. The runtime refuses further proposals on that continuation. This change does not remove previously stored text. Review existing `ChatTurn` and `ChatPendingAction` rows under your retention policy. Expiry changes an action's status and does not erase its payload.

## Entity migration order

After updating `@plumbus/chat` entity definitions, regenerate schema and run migrations in your app:

1. **`ChatSession`** gains `revision INTEGER NOT NULL DEFAULT 0`, `lease_token TEXT`, `lease_expires_at TIMESTAMPTZ`. The `DEFAULT 0` backfills existing rows; no manual backfill needed.

2. **`ChatTurn`** gains `logical_turn_id TEXT`, `continuation_of_turn_id TEXT`, `tools_executed JSONB`, then the **unique** index `chat_turn_session_id_ordinal_idx`. Generated DDL adds the columns first. The unique index assumes `(session_id, ordinal)` is already unique (assigned by `appendTurn` from `existing.length`), which holds for most tables. **Caveat:** the old ordinal allocation is racy under concurrency (read-max-plus-insert; see [design/session-entities.md](./design/session-entities.md)), so a pre-existing high-concurrency table may already hold duplicate `(session_id, ordinal)` rows — the index build then **fails**. Run a dedupe / verification query (e.g. `SELECT session_id, ordinal, count(*) FROM chat_turn GROUP BY 1, 2 HAVING count(*) > 1`) to confirm there are no duplicates before migrating.

3. **`ChatPendingAction`** is a transient (≤15 min TTL) table: `schema_hash` is **retained** (nullable, superseded — not renamed or dropped), and `input_schema_hash` + `tool_binding_hash` are **added** as `NOT NULL DEFAULT ''`. This is an additive `ADD COLUMN` migration — no rename, no drop, no backfill. `status` gains `confirming` / `failed` / `indeterminate`, and `version` / `expected_session_revision` / `attempt_id` / `claimed_at` / `execution_started_at` / `completed_at` / `resume_payload` / `confirmation_projection` are added. Regenerate with `plumbus migrate` after `plumbus generate`; no data migration is required for rows that will expire.

## Composite tenant indexes migration

Three additive composite indexes support tenant-scoped SQL budget aggregation and recent-session queries:

- `chat_turn (tenant_id, recorded_at)`
- `chat_turn (tenant_id, user_id, recorded_at)`
- `chat_session (tenant_id, user_id, last_turn_at)`

Generate and apply the migration in your app:

```bash
plumbus migrate generate && plumbus migrate apply
```

> **Large-table warning:** Standard Drizzle migrations emit non-concurrent `CREATE INDEX` statements, which acquire a `SHARE` lock on `chat_turn` and `chat_session` and block concurrent writes while building. On large production tables, create the three indexes ahead of time with `CREATE INDEX CONCURRENTLY IF NOT EXISTS ...` (outside a transaction) or schedule the migration during a maintenance window.

## Storage requirements

`ChatConversationStore` requires `Repository.updateWhere` on `ChatSession` and `ChatPendingAction`. Adapters without conditional writes fail closed on the first turn/confirmation with `chat.storage_unsupported` (the check runs in the turn/confirm handlers, not at server boot). When counting pending actions, `dbChatSessionStore` uses a conditional status update to retire expired rows. Older adapters that only implement `update` can still count and retire rows, but cannot protect a concurrent claim. Use an adapter with conditional writes for confirmations.

The built-in repository adapter converts `expiresAt`, `claimedAt`, `executionStartedAt` and `completedAt` between ISO strings in `ChatPendingActionV2` and JavaScript `Date` values in the PostgreSQL timestamp columns. Custom `ChatConversationStore` implementations continue to exchange ISO strings. This conversion requires no schema migration.
