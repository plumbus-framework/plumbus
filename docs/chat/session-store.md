# Session store adapters

By default a chat persists to the `ChatSession`, `ChatTurn`, and `ChatPendingAction`
entities through `ctx.data` — your app's PostgreSQL database. Some deployments cannot
do that. A module that reaches its conversation memory through a remote platform, a
port, or another service has no local database, so `ctx.data.ChatSession` does not
exist and the stock pipeline cannot run.

`runChatTurn` accepts an optional third argument for exactly this case:

```ts
runChatTurn(ctx, args, { sessionStore, conversationStore });
```

Both fields are optional. Omit them and nothing changes — the DB-backed default is
used, which is what every existing application already gets.

> **Migration:** this seam adds no schema of its own. But it ships in `@plumbus/chat`
> 0.1.11 alongside the durable-confirmation work, which **does** require a migration —
> all three chat entities gain columns and `chat_turn` gains a unique
> `(session_id, ordinal)` index. If you are upgrading, follow
> [confirmation-persistence.md](./confirmation-persistence.md) first. An app that runs
> entirely on an injected store still needs it if it keeps the chat entities registered.

The point of the seam is to remove the reason to fork. Before it existed the only way
to run a chat on non-DB memory was to re-implement the turn pipeline out of the
exported pieces (`compilePolicy`, `resolveContextSources`, `buildSystemPrompt`,
`validateCitations`) and hand-roll session I/O around them. Such a fork drifts from
upstream on every release. A store adapter keeps you on the real pipeline.

## Two tiers

Storage is split in two, because the two halves have very different requirements.

| Tier | Interface | Required? | Covers |
|---|---|---|---|
| 1 | `ChatSessionStore` | Yes, to inject at all | Session bootstrap, turn append/read, behavioral state, summaries, budget rollups |
| 2 | `ChatConversationStore` | Optional | Tool confirmations and pending actions — lease-based, atomic multi-row commits |

Tier 1 is ordinary session I/O. Any backend that can store and read records can
implement it.

Tier 2 needs conditional (compare-and-set) writes and a session mutation lease so a
confirmed action cannot double-execute or interleave with a concurrent turn. That is a
real constraint, and a remote memory port often cannot satisfy it. Rather than weaken
the guarantee, the framework treats tier 2 as opt-in: a deployment that supplies only
tier 1 gets the full conversational pipeline, and confirmations are refused rather
than committed non-atomically.

## Implementing tier 1

```ts
import type { ChatSessionStore } from '@plumbus/chat';

export const platformSessionStore: ChatSessionStore = {
  async getOrCreateSession(ctx, args) {
    /* ... */
  },
  async loadSession(ctx, sessionId) {
    /* ... */
  },
  async appendTurn(ctx, turn, opts) {
    /* ... */
  },
  async countTurns(ctx, sessionId) {
    /* ... */
  },
  async listTurns(ctx, sessionId, opts) {
    /* ... */
  },
  async updateSessionBehavioralState(ctx, sessionId, behavioralState) {
    /* ... */
  },
  async updateSessionSummary(ctx, sessionId, summaryText, summaryTurnCount) {
    /* ... */
  },
  async loadMergedUserBehavioralState(ctx, userId, limit, tenantId) {
    /* ... */
  },
};
```

Every method takes `ctx` first. That is deliberate: an adapter fronting a remote
platform normally reaches it through `ctx.capabilities` or an app-owned port, so it
needs the execution context that the current turn is running under — including its
auth and tenant scoping.

`createInMemoryChatSessionStore` from `@plumbus/chat/testing` implements this whole
required surface, plus `aggregateForBudget` and `createSession`. Start from it. It
deliberately omits `countActivePendingActions`, which is meaningless without tier 2 —
see [Optional methods](#optional-methods) below.

### Optional methods

| Method | Needed when |
|---|---|
| `appendTurnPair` | Optional performance hook for persisting a user + assistant turn pair with one ordinal count and one trailing `lastTurnAt` update. Stores that omit it automatically fall back to two sequential `appendTurn` calls. |
| `aggregateForBudget` | The chat declares any `budget`. Rolls up turns, tokens, spend, and user messages across a session, user, or tenant so a turn over the cap can be refused. This is cap **enforcement** only — recording what each call cost is core's job and needs nothing from your store. |
| `countActivePendingActions` | The chat sets `budget.actions.perSession`. Counts a session's live pending actions, retiring lapsed ones. |
| `createSession` | Your app bootstraps sessions explicitly. `runChatTurn` never calls it — it uses `getOrCreateSession`. |

These are optional because they are the ones a constrained backend is least likely to
support. `aggregateForBudget` in particular is an analytics query across sessions, not
session I/O.

A missing optional method is never silently tolerated when the chat needs it. Skipping
`aggregateForBudget` would leave a configured spend cap unenforced, so the framework
fails closed instead — see [Startup validation](#startup-validation).

### Invariants an adapter must honor

These are load-bearing for the rest of the pipeline. The DB-backed default implements
them; an adapter that does not will corrupt transcripts in ways the type system cannot
catch.

- **`appendTurn` assigns the ordinal.** The caller passes `ordinal: 0` as a
  placeholder. Derive the real value from how many turns the session already has, so
  reading rows back in ordinal order reproduces the conversation. Also advance the
  session's `lastTurnAt` to the appended turn's `recordedAt`.
- **`appendTurn` honors `persistContent`.** When it is `false` — a chat configured with
  `persistence.messageContent: 'client'` — store the row with an empty `content`.
  Metadata (tokens, cost, model, sources) is still recorded. Treating the flag as
  advisory leaks exactly the message bodies the operator chose not to retain.
- **`appendTurnPair` preserves ordinal order, auditability, failure safety, and overrides.**
  When implemented, it assigns consecutive ordinals `N` (user) and `N + 1`
  (assistant) when turns on a session are serialized / uncontended; under concurrent
  contention without external serialization, bounded retries on SQLSTATE `23505`
  persist both rows at fresh monotonic ordinals (which may not be adjacent), matching
  two sequential `appendTurn` calls. It must honor `persistContent` on both rows and
  advance `lastTurnAt` to the assistant turn's `recordedAt` only after both inserts
  succeed. The DB-backed default performs sequential individual `ChatTurn.create`
  calls (one `count` on the fast path, user `create`, assistant `create`, trailing
  `sessions.update`) with bounded re-count retries on SQLSTATE `23505` unique
  `(sessionId, ordinal)` conflicts during concurrent turns, so both rows retain
  individual audit records, concurrent turns do not drop assistant rows, a failed
  user insert never writes an orphan assistant row or advances `lastTurnAt`, and
  non-conflict failures propagate immediately without advancing `lastTurnAt`.
  Both `dbChatSessionStore` and `createInMemoryChatSessionStore` detect when a
  spread/wrapped store overrides `appendTurn` (e.g.
  `{ ...dbChatSessionStore, appendTurn: custom }`) and automatically delegate
  sequentially to `this.appendTurn` instead of bypassing the override.
- **`getOrCreateSession` enforces ownership.** If a session exists under the requested
  id but belongs to a different `userId`, raise `ctx.errors.notFound` instead of
  returning it. Otherwise a guessed session id reads another user's conversation.
  Do the same when the session was created for a different `chatName`: a session is
  bound to its chat (chat 0.3.2+), and `runChatTurn` also refuses a returned row whose
  `chatName` is set and differs. The same applies to the tenant: a session stored
  under one tenant (or under none) is not returned to a caller in another tenant —
  missing, `null` and `''` all mean "no tenant", so a session stored without a tenant
  keeps serving callers without one. `runChatTurn` also refuses a returned row that
  records a `tenantId` other than the caller's. This holds where the repository does
  not filter by tenant (a `tenantScoped: false` chat built through
  `requestContext.dependencies: 'route-config'`), so a user valid in several tenants
  cannot reuse a session id across them. Concurrent first turns racing the same id
  must converge on one row.
- **`listTurns` returns ascending ordinal order,** and `limit` keeps the *newest*
  `limit` turns, still returned oldest → newest. `history.includeLastTurns` reads the
  model's history window through it, so a store that returns the first turns instead
  sends the model the start of a long conversation and drops the recent turns
  (both built-in stores returned the oldest turns up to chat 0.4.0-beta.3 / 0.3.2).
- **`appendTurn` keeps `clientActions` and `moderation` when present** (chat
  0.4.0-beta.4). An assistant row may carry the validated client actions of the reply
  and the moderation code `validateReply` recorded when it replaced the reply (or fell back after a `regenerate`, or accepted it with a `code`). Both are
  optional; store them with the row if the app relies on them. Only the accepted or
  replacement text ever reaches `appendTurn` when `validateReply` is configured — a
  rejected draft is never passed to the store. (The DB-backed default keeps them only
  with `chatTurnWithReplyMetadataEntity`.)
- **`loadMergedUserBehavioralState` merges oldest → newest,** so later sessions win on
  key collision. Cooldowns declared with `scope: 'user'` are only enforceable across
  sessions if this reflects other sessions' state. `runChatTurn` passes the session's
  tenant as the optional fourth argument, `tenantId`; when it is set, merge only the
  user's sessions in that tenant, or state from one tenant applies in another. A
  missing, `null` or `''` tenant id means "no tenant" and leaves the merge unscoped. A
  store that ignores the argument keeps working, but merges across tenants.
- **`aggregateForBudget` ANDs its filters.** Per-user caps query with `userId` and the
  session's `tenantId` together: count only that user's turns in sessions of that
  tenant, so one tenant's usage never exhausts another tenant's allowance.

One divergence to be aware of: the DB-backed default goes through core's
`Repository.findMany`. Core 0.9.0-beta.12 and earlier clamped `limit` to the range 1–100;
later cores honour `limit` exactly (0 included) up to the host's read ceiling
(`data.readCeiling`, default 1000). An adapter should honour the raw limit the same way.

## Wiring it up

Through HTTP routes:

```ts
registerChatRoutes(app, routeConfig, chats, {
  sessionStore: platformSessionStore,
  // store: myConversationStore,   // optional tier 2
  authenticator,
});
```

Through the capability surface:

```ts
createChatTurnCapability(chat, { sessionStore: platformSessionStore });
```

Directly:

```ts
for await (const evt of runChatTurn(ctx, args, { sessionStore: platformSessionStore })) {
  // ...
}
```

Guards receive the store too. A custom guard that needs session state should read
`state.sessionStore` rather than `ctx.data`, falling back to the default when it is
absent:

```ts
import { resolveChatSessionStore } from '@plumbus/chat';

const myGuard: Guard = async (turnCtx, state) => {
  const store = resolveChatSessionStore(state.sessionStore);
  const session = await store.loadSession(state.ctx, turnCtx.sessionId);
  // ...
};
```

## Startup validation

`registerChatRoutes` calls `assertChatStoresSupportChats` for every registered chat.
It is a no-op unless a `sessionStore` is injected — applications that inject nothing
are unaffected — and it throws `ChatStoreUnsupportedError` when a chat needs something
the supplied stores cannot do:

| Condition | Error code |
|---|---|
| Chat declares a `budget`, store has no `aggregateForBudget` | `chat.budget_unsupported` |
| Chat sets `budget.actions.perSession`, store has no `countActivePendingActions` | `chat.budget_unsupported` |
| Chat can raise confirmations (`policy.toolCalling.enabled`, or `policy.action.allowedCapabilities`) and no `conversationStore` was supplied | `chat.storage_unsupported` |

Call it yourself if you drive `runChatTurn` without the HTTP layer:

```ts
import { assertChatStoresSupportChats } from '@plumbus/chat';

assertChatStoresSupportChats({ chats, sessionStore, conversationStore });
```

The same conditions also fail closed at turn time, so a direct caller that skips the
startup check still cannot silently run with an unenforced budget. Confirmations
raised by a tier-1-only deployment emit a `chat.storage_unsupported` notice and no
pending action is created.

## What an adapter does not change

An injected store replaces chat persistence only. The turn still needs the rest of the
execution context, and those subsystems are unaffected:

- `ctx.ai` — every model call, including the scope preflight and summarizer.
- `ctx.events` — `chatTurnCompletedEvent` and `chatRefusalRecordedEvent`.
- `ctx.auth` — the session's `userId` and `tenantId` come from here.
- `ctx.time`, `ctx.errors`.
- `ctx.audit` — capability execution reached from `capabilityContext` or tool calling
  records audit entries through core.

### Cost tracking is not budget enforcement

These are separate systems, and only the second one cares about your store.

**Cost tracking** happens inside core's AI service, in `recordProviderCost`. Every
provider call updates the in-memory cost tracker and fires the app's
`onAICostRecorded` hook, tagged with the `costContext` chat attaches
(`serviceArea: 'chat'`, `operationName: 'chat.<name>'`). None of it reads
`ChatSession` or `ChatTurn`, so an injected store does not change what is recorded.

**Budget enforcement** (`budget.*` on a chat) is the separate question of whether to
*refuse a turn* that would exceed a cap. That answer is computed by aggregating stored
turn rows, which is why it needs `aggregateForBudget` from your store.

So `chat.budget_unsupported` means "this store cannot enforce a cap." It never means
spend has stopped being recorded.

One thing to wire up separately on a database-free deployment: the AI service always
fires `onAICostRecorded`, but whether that record is *persisted* is up to the hook. The
standard `createServer` wiring hands the hook a `db` handle and writes there, so an app
without a database needs to point its hook somewhere else. That is independent of chat.

### Limitations

- **`ctx.data` is still required by `ExecutionContext` itself.** Core's context type
  declares `data` as non-optional and `createServer` requires a database, so a store
  adapter makes the *chat pipeline* database-free, not the whole framework. An
  application composing its own `ExecutionContext` controls what it puts there; an
  application on `createServer` still stands up a database even if chat no longer
  writes to it.
- **`chatConfirmAction` and `chatListTurns` read `ctx.data` directly.** They are
  module-level capabilities with no injection point. A tier-1-only deployment does not
  use `chatConfirmAction` anyway (it has no confirmations); `chatListTurns` should be
  replaced with your own read capability against the same backend.

## Testing

`@plumbus/chat/testing` exports `createInMemoryChatSessionStore`, a Map-backed store
that never touches `ctx.data`:

```ts
import { createInMemoryChatSessionStore } from '@plumbus/chat/testing';

const store = createInMemoryChatSessionStore();

for await (const evt of runChatTurn(ctx, args, { sessionStore: store })) {
  events.push(evt);
}

expect(store.__turns).toHaveLength(2);
expect(store.__turns.map((t) => t.ordinal)).toEqual([0, 1]);
```

`mockChatRuntime` takes the same options bag as a fourth argument.

To prove an adapter path is genuinely free of `ctx.data`, run the turn against a
context whose `data` throws on any access. The framework's own suite does this in
`packages/chat/src/session/__tests__/session-store-injection.test.ts` — copy the
`contextWithoutData` helper for your own adapter's conformance test.

See also [testing.md](./testing.md) for the general chat test helpers.
