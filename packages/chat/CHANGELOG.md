# Changelog

## 0.4.0-beta.11 — 2026-12-30 — budget totals in the database

Peer ranges unchanged. No migration is required.

- **Budgets are summed in the database** instead of loading every turn, and all scopes are checked at the same time. A total that is missing or malformed refuses the turn. Totals stay per tenant.
- **`turn.started` is sent after the budget check has answered.** The order of events is the same.
- **`ChatSessionStore.appendTurnPair`** (optional): stores a user and an assistant turn with one count. Stores without it work as before.
- **Fixed:** a tool schema changed in place is noticed; the cached one was used before.
- **Fixed:** confirming actions on PostgreSQL, with `@plumbus/core` 0.9.0-beta.36. Before, every step failed with `value.toISOString is not a function`.
- Previews of truncated tool results can differ in length.
- **Indexes (optional migration):** `chat_turn (tenant_id, recorded_at)`, `chat_turn (tenant_id, user_id, recorded_at)` and `chat_session (tenant_id, user_id, last_turn_at)`. On large tables create them `CONCURRENTLY` first.

## 0.4.0-beta.10 — 2026-12-14 — security fixes

Peer ranges unchanged. No migration. Custom store contracts change only additively.

- **Tenant binding:** sessions and pending actions match on user, chat **and tenant**. The same user in another tenant gets "session not found" and `chat.action_not_found` on `/confirm`.
- **Per-tenant aggregates:** per-user budget caps and `scope: 'user'` cooldowns count only the current tenant's sessions (`ChatSessionStore.loadMergedUserBehavioralState` takes an optional `tenantId`). A caller without a tenant behaves as before.
- **`streamDeltas`:** with a custom `extractText`/`answerOf` or a closed gate, outputs over 4 KB are reparsed only after 1/8 growth, keeping total work linear; `flush()` at the end produces the same final text.

## 0.4.0-beta.9 — 2026-12-14 — main 0.3.6 merge and chat turn pipeline performance pass

Peer ranges unchanged. No migration.

- **From main (0.3.6):** turn timeout cleanup, bounded queries, and Tier 2 memory/GC fixes.
- **Performance:** O(N) incremental JSON parser for `streamDeltas`, bounded summarization `listTurns(..., { limit })` using `ordinal`, `WeakMap`-cached capability/flow tool schemas and hashes, clamped initial slice in `truncateJson`, skipped unused `answerObs` accumulation in agent mode, removed redundant immediate lease renewal on confirm-resume, and concurrent `Promise.all` budget aggregations.
## 0.4.0-beta.8 — 2026-12-10 — clarify `streamDeltas` guard/validation ordering

**No migration.** Peers unchanged.

### Documentation

- Clarified in `ChatConfig.streamDeltas` JSDoc and `docs/chat/defining-chats.md` that incremental `message.delta` chunks stream before post-turn guards and `validateReply` run (reconciled later via `message.replaced`), so guarded surfaces should supply `streamDeltas.gate` or keep `streamDeltas: false`.

## 0.4.0-beta.7 — 2026-12-10 — incremental structured-output streaming (`streamDeltas`) and extended `ChatUsage`

Opt-in. **No migration.** Peers unchanged.

### Added

- **Incremental structured-output streaming (`defineChat({ streamDeltas })`):** opt-in `streamDeltas: true` or `{ gate?: (partialOutput) => boolean, extractText?: (partialOutput) => string | null }` incrementally parses partial JSON snapshots during `ctx.ai.streamGenerate` and emits monotonic `message.delta` chunks before `done`, without exposing raw JSON syntax. Defaults to `answerOf(partial)` when declared, else `partial.answer`. `gate` holds streaming until leading classification or safety fields finish parsing. Post-turn guards, per-turn budget refusals, and `validateReply` replacements/regenerations reconcile client bubbles through `message.replaced`. Default (`false` / omitted) preserves single-delta behavior on `done`.
- **Extended `ChatUsage`:** `turn.completed.usage`, tool-phase usage, and confirm-resume usage now forward provider-reported `cachedInputTokens`, `cacheWriteTokens`, and `reasoningTokens` alongside `tokensIn` and `tokensOut` (omitting optional fields when unreported by the provider).

## 0.4.0-beta.6 — 2026-11-20 — stable chat 0.3.4 merged

Bug fixes from main. **No migration.** Peers unchanged.

- **Path B tools resolve canonical capability names (0.3.4).** `policy.toolCalling.capabilities` accepts the canonical `<domain>.<name>` the server's runtime resolves; over the HTTP routes a bare name failed every turn with `chat.tool_unknown_capability`. The model is offered the bare capability `name` (it must match `^[A-Za-z][A-Za-z0-9_-]{0,63}$` and be unique in the chat); execution and pending actions keep the canonical name.
- **A staged tool-calling chat with `scopePreflight: false` keeps its own `off_topic` refusals (0.3.4).** Scope coherence turns `off_topic` back into in-scope only when a preflight actually ran. This also applies to a regenerated reply.

## 0.4.0-beta.5 — 2026-11-16 — regenerate a refused reply; a prompt's own answer text

Both additions are opt-in; chats that use neither behave as before. **No migration.** Peers unchanged.

- **`validateReply` can `regenerate`.** New verdict `{ decision: 'regenerate', feedback, code, fallback: { text, code?, clientActions? } }`: the runtime calls the model again **within the same turn** — same prompt, same prompt input and history, then the draft (the structured output as JSON, or the plain text) and the app's `feedback` as the next messages — runs the post-turn guards and `validateReply` on the new reply. A streamed turn shows the new draft with `message.replaced { text, code }` (several may come in one turn; the last wins); a confirm resume shows nothing until the reply is checked. Staged Path B regenerates the answer phase over the same tool results; agent orchestration regenerates on the agent's own thread without tools; confirm resumes regenerate the continuation call. A regeneration never proposes an action.
  - **Bounded** by the new `maxRegenerations` option (on `RunChatTurnOpts`, `RegisterChatRoutesOpts`, `ChatPreparedTurn`, `ResumeAfterConfirmArgs`; 0..3, default 1). A `regenerate` past it ends in the verdict's required `fallback`, persisted like a `replace` with `fallback.code` (default: the verdict's `code`). A failing regeneration call also ends in the fallback, after `notice chat.regeneration_failed` — or `chat.budget_exceeded` when the call took the turn past `budget.perTurn`.
  - **Governed like the first call:** every regeneration goes through `ctx.ai` tagged `chat.<name>.regenerate`; its tokens and cost are added to the turn's `usage` / `cost` and to the stored assistant turn, `budget.perTurn` is re-checked, and the new `turn.completed.regenerations` counts the calls.
  - `ChatReplyValidationContext.regeneration: { attempt, remaining }` tells the validator where it stands. `accept` may carry an optional `code`, recorded as the moderation code (e.g. "passed after a regeneration"). New type `ChatReplyFallback`.
- **`answerOf(output) => string` on `defineChat`.** A custom prompt whose output carries its reply in its own shape (parts, sections) no longer needs a flat `answer` field: the runtime streams, guards, validates and persists the text `answerOf` returns, for every completion (turn, regeneration, confirm resume, agent final answer). `reply.modelOutput` still carries the whole output. `defineChat` no longer warns that `answer` is missing for such a chat and rejects `answerOf` without `prompt`; a non-string result fails the turn (`chat.turn_error`). The base `answer` field stays the default.
- Fix: a structured output read from the stream is now interpreted after the stream ends, so a failure reading it (a broken `answerOf`) fails the turn instead of being taken for a stream failure.

## 0.4.0-beta.4 — 2026-11-12 — reply validation, client actions, multi-turn evaluations

All additions are opt-in; chats and routes that set none of the new options behave as before. **No migration** unless you choose `chatTurnWithReplyMetadataEntity`. Peers unchanged.

- **Request-context seam on `registerChatRoutes`** (`/turn` and `/confirm`): `requestContext.dependencies: 'route-config'` builds the request's context through `routeConfig.resolveDependencies` (the seam capability routes use, so an app's tenant-binding and session-liveness gates run for chat; access is evaluated after it, `PlumbusError` refusals keep their status); `requestContext.bindTenant` binds the tenant from the request (e.g. hostname) or refuses — `audienceTenantOverride` is then ignored; `requestContext.checkSession` refuses a dead session with 401 `chat.session_not_live`. New `prepareTurn` fills `promptInput`, `trustedHistory` and a per-turn `validateReply` for each turn (request body fields are never copied into the prompt input). New types `ChatRequestContextSeam`, `ChatRequestContextArgs`, `ChatRouteRefusal`, `ChatPreparedTurn`.
- **Validate before persist.** `validateReply(reply, turn)` (on `RunChatTurnOpts`, `RegisterChatRoutesOpts`, `prepareTurn`, and through `createChatTurnCapability(chat, opts)`) runs on the finished reply before the assistant turn is written, and on the answer after a confirmed tool. It accepts, or replaces the text with an app line and a moderation code. Only the accepted or replacement text is persisted. New event **`message.replaced { text, code }`** tells the client to swap the streamed bubble; `turn.completed.moderation` carries the code. A throwing validator fails the turn closed (`chat.reply_validation_failed`, nothing persisted, draft withdrawn). A post-turn guard that rewrites an already-streamed answer now also emits `message.replaced` (`chat.reply_rewritten`), so redactions reach the client bubble. New types `ChatReplyValidator`, `ChatReplyVerdict`, `ChatFinalReply`, `ChatReplyValidationContext`, `ChatRefusalReason`.
- **Client actions.** `defineChat({ clientActions: { schema, maxPerReply? } })` (default 1, max 10): app-defined UI moves read from the prompt output's `clientActions`, validated (`chat.client_action_invalid`), capped (`chat.client_actions_truncated`), returned on `turn.completed.clientActions` and persisted with the assistant turn (`ChatTurnRow.clientActions`, `ChatTurnWrite.clientActions`). Distinct from server `actions` / tool calling. Opt-in entity `chatTurnWithReplyMetadataEntity` (also on `@plumbus/chat/session`) adds optional `clientActions` and `moderation` JSON columns for the DB-backed store; apps keeping `chatTurnEntity` need no migration and do not store these two fields.
- **Rolling summary.** Written in the conversation's locale (`policy.reply.locale`, else the session locale; `history.summarize.locale` overrides). The previous summary and turns are sent as delimited, escaped JSON data, never interpolated raw: `chat.summarize.history` now takes `{ conversationData, languageInstruction }` (was `{ previousSummary, turnsText }`) — apps that override that prompt must follow. `history.summarize: false` turns it off explicitly (it stays off without `thresholdTurns`). It now summarizes only turns not yet in the summary (it re-summarized the whole history on every turn past the threshold) and keeps using the stored summary on turns where it does not run. Chats without a summarize threshold no longer list the whole session each turn.
- **Multi-turn evaluations.** Scenarios take `when: { turns: [...] }` (scripted) or `when: { simulate: { user, maxTurns, opening? } }` (simulated user), `perTurn: { then?, judge? }` and a whole-conversation `judge`. `runChatEvaluation` gains `sessionIdFor` and `turnInputs`; verdicts carry `transcript`. New exact assertions `expectTurnCompleted`, `expectTurnFailed`, `expectCompletedInScope`, `expectCompletedRefusalReason`, `expectReplyReplaced`, `expectClientActions` (the original four keep their semantics). Model-backed helpers `promptUserSimulator` and `promptJudge`; `checkAssertion` on `@plumbus/chat/eval`. A `trace` now records each event once (was twice).
- **Read-only query tools.** `policy.toolCalling.readOnlyQueries: true` binds a `kind: 'query'` capability whose only effects are `data` (and `ai`) as an auto tool, so a read-only app function (e.g. "read an earlier conversation") runs inside a turn without confirmation; results are fed back to the model, bounded by `maxToolRounds`. `isConfirmCapability(cap, { readOnlyQueries })` and `bindChatCapabilityTools(..., { readOnlyQueries })` take the option. Documented with an example in `docs/chat/tool-calling.md`.
- Public export surface test added (`src/__tests__/public-api-surface.test.ts`).
- **Fix: `history.includeLastTurns` sent the oldest turns** (also on main as stable 0.3.x, unreleased). For a server-persistence chat longer than the window, the model was given the first N turns of the session instead of the last N. `ChatSessionStore.listTurns(…, { limit })` now returns the newest `limit` turns, still oldest → newest, in the DB-backed default and in `createInMemoryChatSessionStore`; custom stores must do the same (`docs/chat/session-store.md`). Once a rolling summary exists it now also runs when an unsummarized turn would fall outside the window, and keeps at most `includeLastTurns` turns out of it, so every earlier turn is in the summary or the window. Chats with `messageContent: 'client'` or `trustedHistory` are unaffected.

## 0.4.0-beta.3 — 2026-11-09 — security release

- **Requires `@plumbus/core` 0.9.0-beta.9 or later** (peer `">=0.9.0-beta.9 <0.10.0"`, was `">=0.9.0-beta.7 <0.10.0"`).
- **Breaking: cookie auth needs browser checks.** `registerChatRoutes` with `authCookieNames` but without both `csrfSecret` and `externalBaseUrl` is a startup error, because cookie-authenticated `/turn` and `/confirm` would not be checked for Origin or CSRF. `requireBrowserSecurity: false` downgrades it to a warning.
- **From main (stable 0.3.2):** a session id only works with the chat that created it (another chat's id fails as `Session not found` instead of loading its history); the pre-turn pending-action check resolves the session by id, caller and chat first, so another user's or chat's action id and expiry are not returned (`ChatConversationStore.inspectSession` takes an optional `{ owner, chatName }`, which custom stores should honor); `turn.failed` no longer carries raw internal, provider or database error text.

## 0.4.0-beta.2 — 2026-11-02

- **Requires `@plumbus/core` 0.9.0-beta.7 or later** (peer `">=0.9.0-beta.7 <0.10.0"`, was `">=0.9.0-beta.6 <0.10.0"`): this release imports `@plumbus/core/sdk`, which earlier betas do not have. On the beta line `@plumbus/core/sdk` does not export `createExecutionContext`; it stays on `@plumbus/core/runtime`, as before.

### From main (stable 0.3.1)

- Add `@plumbus/chat/session` for governed worker execution, entity definitions and events without HTTP/evaluation tooling. Runtime modules import the core SDK instead of the broad tooling entry.

## 0.4.0-beta.1 — 2026-10-26

- **zod 4.** Keyed `z.record`s; `defineChat` no longer freezes the zod schemas inside a definition (zod 4 fills some of their properties lazily, which failed on a frozen schema). Core peer `>=0.9.0-beta.6 <0.10.0`.

## 0.4.0-beta.0 — 2026-10-14 — core 0.9 beta family

### Upgrade boundary

- Beta prerelease of the coordinated core 0.9 family (core 0.9.x, UI 0.10.x, MCP 0.8.x, voice 0.7.x, other add-ons 0.4.x), published under the branch-named npm dist-tag `plumbus-next`. npm `latest` stays on the 0.8 stabilization family (core 0.8.1, UI 0.9.0, MCP 0.7.0, voice 0.6.0, auth 0.3.1, other add-ons 0.3.0).
- The 0.8 numbers went to that stable family on `main`, so the beta line moved up one minor: 0.4.0-beta.0 follows 0.3.0-beta.1 and contains everything in the previous betas plus the stable changes merged from `main` (stable 0.3.0). Install the whole beta family together and follow the [0.9 upgrade notes](../../docs/upgrading-core-0.9.md) and the [stabilization upgrade guide](../../docs/upgrading-stabilization.md).
- Plumbus peers are now `@plumbus/core` `>=0.9.0-beta.0 <0.10.0`, `@plumbus/knowledge-base` `>=0.4.0-beta.0 <0.5.0` (optional); they stay prerelease-inclusive until the family goes stable.

### From the earlier betas

- Custom-agent structured output through the optional server-only `onAgentOutput` while emitting only `content` (0.3.0-beta.1, also in stable 0.2.2).

### From main

- **Vitest 5.0.4** test toolchain and the Node floor `^22.12.0 || ^24.0.0 || >=26.0.0` (was `>=20.6.0`), with package instructions and compatibility guidance refreshed for core 0.8 and agent wiring v21 (stable 0.3.0).
- Runs on `@plumbus/core` 0.9.0-beta.0, which also carries the stable core 0.8.0 fixes (PLB-01..PLB-10: event delivery policy, Redis startup and claim/reclaim recovery, flow claim fencing, durable scheduler ticks and schedule definitions, retry deadlines and flow dead letters, durable job publication, configuration overrides and app config files) and core 0.8.1's background-loop fixes (scheduler poll, delayed-wake promoter).

## 0.3.5 — 2026-12-11

Memory, timer, and query performance fixes. No database migration and no peer range changes.

### Fixed

- **Eliminated per-turn timer leaks** with disposable `createTurnTimeout()`, forwarded abort signals to context resolvers, and skipped non-streaming fallback LLM calls after an abort.
- **Opt-in streaming disconnect teardown (`abortOnDisconnect`).** Pass `abortOnDisconnect: true` to `registerChatRoutes()` to abort in-flight streaming SSE `/turn` LLM generation when the client disconnects (defaults to `false` to preserve existing background-completion behavior). Non-streaming turns and side-effecting `/confirm` executions are never aborted on disconnect.
- **Bounded database hydration.** Used `count()` for turn counts, projected/date-filtered budget queries, skipped full `listTurns` when summarization is disabled, bounded recent user session queries, pruned expired cooldown entries, and healed legacy inflated `summaryTurnCount` values in `maybeSummarize()`.

## 0.3.4 — 2026-11-16

## 0.3.1 — 2026-11-02

- **Requires `@plumbus/core` 0.8.3 or later** (peer `">=0.8.3 <0.9.0"`, was `0.8.x`): this release imports `@plumbus/core/sdk`, which core 0.8.2 does not have. Upgrade core together with this package.
- Add `@plumbus/chat/session` for governed worker execution, entity definitions and events without HTTP/evaluation tooling. Runtime modules import the core SDK instead of the broad tooling entry.

## 0.3.0 — Stabilization compatibility family

- Upgrade the framework test toolchain to **Vitest 5.0.4** and require Node 22.12+ on the 22.x line, Node 24.x, or Node 26+.

Requires the coordinated core 0.8 family. Follow the [stabilization upgrade guide](../../docs/upgrading-stabilization.md) and the installed `node_modules/@plumbus/core/instructions/stabilization.md`; update installed Plumbus packages together.

- Update Plumbus peers to `@plumbus/core` `0.8.x`, `@plumbus/knowledge-base` `0.3.x` (optional). This minor line makes the compatibility change an explicit upgrade.
- Refresh package instructions and compatibility guidance for core 0.8 and agent wiring v21. Runtime APIs in this add-on are unchanged.

## 0.3.0-beta.1 — 2026-09-23

Carries 0.2.2 from `main` into the beta family.

- Expose custom-agent structured output through the optional server-only `onAgentOutput` while emitting only `content`. Custom-agent tool turns validate their prompt output without retrying malformed final answers. This needs `@plumbus/core` 0.8.0-beta.6 or later; upgrade core and chat together. The peer range is unchanged.

## 0.3.0-beta.0 — 2026-09-11 — core 0.8 beta family

### Upgrade boundary

- Beta prerelease of the coordinated core 0.8 family (core 0.8.x, UI 0.9.x, MCP 0.7.x, voice 0.6.x, other add-ons 0.3.x), published under the branch-named npm dist-tag `plumbus-next` (`latest` stays on the 0.7 family). Previous caret ranges exclude it; install the whole family together and follow the [0.8 upgrade notes](../../docs/upgrading-core-0.9.md). Internal peers use prerelease-inclusive ranges (for example `>=0.8.0-beta.0 <0.9.0`) until the family goes stable.

## 0.2.2 — 2026-09-23

- Expose custom-agent structured output through optional server-only `onAgentOutput` while emitting only `content`. Custom-agent tool turns validate their prompt output without retrying malformed final answers.
- Use core `0.7.2` or later in the `0.7.x` family for this validation behavior; upgrade core and chat together when using structured custom-agent output.

## 0.2.1 — 2026-09-10

### Fixed

- Publish the corrected package README without the added “Release family” banner, using normal `latest` publication. Runtime behavior and peer dependencies are unchanged from 0.2.0.

## 0.2.0 — 2026-09-10

### Upgrade boundary

- This release is an explicit minor-line upgrade. Previous caret ranges exclude it; install the coordinated core 0.7.x family and follow the [migration checklist](../../docs/upgrading-security-release.md). Packages publish to npm’s default `latest` dist-tag.

### Agent instructions

- Updated packaged guidance for the security release and linked the core upgrade checklist. Refresh generated app instructions with `plumbus init --patch` (wiring v16).

### Security

- Place built-in instructions in the system role; encode context, summaries, and staged tool observations as untrusted data. Bound rendered context items to 32,000 characters.
- Public chat protocol and configuration interfaces are unchanged. Model behavior can change because instruction roles and context framing are corrected. Deploy with core 0.7.0 for request-scoped RAG and prompt-substitution fixes. [Migration guide](../../docs/upgrading-security-release.md).

## 0.1.12 — 2026-08-31 — agent-orchestrated provider tools

### Added

- **`policy.toolCalling.orchestration: 'agent'`.** A custom plain-text chat prompt now drives the provider-native tool loop itself. A no-tool turn returns that first completion as the answer; a tool turn executes the capability and continues the same prompt with the native observation. This removes the staged path's unconditional scope check/tool router/separate answer composer for trusted domain chats. The default remains `'staged'`.
- **`policy.toolCalling.scopePreflight`.** Defaults to `true` for staged orchestration and `false` for agent orchestration. Agent mode without preflight needs no `chat.scopeCheck` / `chat.toolRound` prompt re-exports or `ChatRegistry`.
- **Programmatic chat inputs.** `runChatTurn` accepts server-owned `promptInput`, uncapped `trustedHistory`, caller cancellation via `signal`, and `opts.resolveCapability` for capability-hosted callers whose execution context intentionally hides `ctx.__runtime.resolveCapability`. Resolved tools still execute through `executeCapability` with their normal access policy.
- **Turn model metadata.** `turn.completed` now includes optional `model` and `provider` fields.
- **Optional nested AI tool accounting.** `policy.toolCalling.includeNestedAiUsage` includes `generateWithUsage` / `streamGenerate` calls made inside auto tools in logical-turn totals. Existing staged chats default to `false`; new agent orchestration defaults to `true`.
- **Nested AI call attribution.** Programmatic callers may provide `RunChatTurnOpts.onNestedAiCall` to observe the prompt, provider/model, usage, cost, and logical-turn-inclusion flag for each successful AI call inside an auto capability tool. The callback is server-only and does not remove that usage from Chat budgets.

### Changed

- Agent-orchestrated custom prompts may use a plain-text/single-field schema; Chat synthesizes the standard policy output envelope around the raw final answer, so the five structured base fields are not required in this mode.
- Confirm/resume payloads carry server-owned agent prompt input so a confirmed tool can resume the same custom prompt contract.
- **Provider-aware tool AI.** `policy.toolCalling.ai` can override `provider`, `model`, and provider-neutral `reasoning` for selection, continuation, terminal answer, and confirm/resume. When omitted, the round inherits prompt/runtime overrides. Core adapters own wire translation; deprecated `reasoningEffort` remains compatibility-only.
- Anthropic provider continuation state is retained on internal assistant tool messages, including durable confirm/resume payloads, so thinking signatures are not discarded between rounds.

### Compatibility

- The existing Chat runtime still loads with its prior core floor (**≥ 0.6.11**): Chat owns its new validation constants/types and imports no new 0.6.18 runtime exports. Only an explicitly configured `policy.toolCalling.ai` override requires core **≥ 0.6.18**; older cores receive a structured `turn.failed` event with code `chat.core_version_unsupported`.

## 0.1.11 — 2026-07-26 — provider-native tool calling + injectable session store

### Added

- **Path B — provider-native tool calling (`policy.toolCalling`).** Capabilities and `autoStartFlows` are bound as provider-native tools; a bounded per-turn loop (`maxToolRounds` default 5, range 1..20) drives the provider through tool rounds using the registered `chat.toolRound` prompt. Chat does **not** call core's `runToolLoop`. Auto-mode tools execute inline via `ctx.__runtime.resolveCapability` + `executeCapability` (access policy enforced); confirm-mode tools pause the turn with `confirmation_required` and execute on confirm. `autoStartFlows` tools additionally run under a bounded per-turn flow budget so a single turn cannot start an unbounded number of flows.
- **`POST /chat/:name/confirm` — always framework-invoke + resume.** Confirm-mode tool calls (Path B) are always executed through the framework capability pipeline on confirm, then the tool loop is resumed from a durable `resumePayload` to produce the final answer. Confirm reuses `/turn` authentication via `ChatRequestAuthenticator`; cookie-authenticated writes additionally require exact-Origin + a session-bound CSRF token.
- **New events** — `tool.started`, `tool.completed`, `tool.failed`, and `confirmation.resolved`. `confirmation_required` keeps its underscore discriminator (wire compat) and gains optional `inputSchemaHash` and a validated `projection`. `pendingStatus` includes `expired`.
- **Lease-based `ChatConversationStore`** — `acquireSessionMutation` / `commitProposal` / `claimPending` / `completePending` make propose and confirm+resume atomic; `ChatTurn` uses a unique `(sessionId, ordinal)` index. Adapters without a conditional/transactional write path fail closed with `chat.storage_unsupported`, raised the first time a turn or confirm needs a conditional write (`createChatConversationStore` probes the repository), not at process start.
- **Durable `ChatPendingActionV2`** — stores only the **normalized** input (resolved contract, `argumentsStatus 'parsed'`, Zod-validated, defaults/coercions applied); confirm never re-reads input from the client. Invalid arguments produce no pending row — one safe `chat.tool_arguments_invalid` observation instead.
- **Binding hash** — `toolBindingHash` (with `targetVersion` from `CapabilityContract.version` or the input-schema-hash fallback; flow `targetVersion` is the flow input-schema hash) is re-verified at confirm time; drift fails with `chat.binding_changed`. Flow tools use the reserved `flow__` prefix and portable grammar (flow names ≤ 57 chars).
- **Existing-pending rule** — `/turn` checks the live pending action before scope/provider work: `pending` → `chat.pending_action_exists`; `confirming` → `chat.session_busy`; expired pending is atomically terminalized then the turn proceeds. `409` body is `{ code, actionId, expiresAt }`.
- **New `@plumbus/chat/protocol` subpath.** `CHAT_CSRF_COOKIE_NAME` and `CHAT_CSRF_HEADER_NAME` now live in a dependency-free, browser-safe module and are re-exported unchanged from the package root, so existing server-side imports keep working. **Browser code must import them from `@plumbus/chat/protocol`**: reaching them through the package root pulls in `runtime/csrf.ts` (`node:crypto`) and, via `@plumbus/core`, the whole CLI including drizzle-kit and esbuild — a graph strict bundlers such as Turbopack refuse to resolve for a client component. `@plumbus/chat-ui`'s `useChat` was switched to the subpath; hand-rolled clients should do the same.
- **Injectable session storage (`runChatTurn(ctx, args, { sessionStore })`).** Chat persistence is now a two-tier contract. Tier 1, the new `ChatSessionStore`, covers session bootstrap, turn append/read, behavioral state, summaries, and budget rollups; tier 2 is the existing lease-based `ChatConversationStore` for tool confirmations. Supplying a tier-1 store lets a deployment with no local database run the stock turn pipeline against its own memory backend instead of maintaining a fork of it. Every method takes `ctx` first so an adapter can reach an app-owned port. See [`docs/chat/session-store.md`](../../docs/chat/session-store.md).
- **`sessionStore` option on the entry points** — `RegisterChatRoutesOpts.sessionStore`, `createChatTurnCapability(chat, opts)`, `runChatEvaluation(..., { stores })`, and `mockChatRuntime(..., options, stores)`. Guards receive the store as `GuardState.sessionStore`; custom guards should resolve it with `resolveChatSessionStore(state.sessionStore)` rather than reading `ctx.data`. When `registerChatRoutes` is given a `sessionStore` and no `store`, the C5 pre-turn live-pending probe is skipped: a tier-1-only deployment cannot hold pending actions, and the probe would otherwise read `ctx.data`.
- **`createInMemoryChatSessionStore`** (`@plumbus/chat/testing`) — a Map-backed tier-1 store that never touches `ctx.data`, usable as both a test double and a reference implementation. It covers the whole required surface plus `aggregateForBudget` and `createSession`; it omits `countActivePendingActions`, which is meaningless without tier 2.
- **New exports.** From the root barrel: `ChatSessionStore`, `RunChatTurnOpts`, `ChatBudgetAggregate`, `ChatBudgetAggregateQuery`, `ChatBudgetAggregator`, `CreateChatSessionArgs`, `GetOrCreateChatSessionArgs` (types); `dbChatSessionStore`, `resolveChatSessionStore`, `requireChatBudgetAggregator`, `assertChatSessionStoreSupportsBudget`, `assertChatStoresSupportChats`, `ChatStoreUnsupportedError` (values). From `@plumbus/chat/testing`: `createInMemoryChatSessionStore`.
- **Startup validation via `assertChatStoresSupportChats`,** applied by `registerChatRoutes` to every registered chat. It is a no-op unless a `sessionStore` is injected, and throws `ChatStoreUnsupportedError` when a chat declares a `budget` the store cannot aggregate (`chat.budget_unsupported`), caps pending actions the store cannot count (`chat.budget_unsupported`), or can raise confirmations with no `conversationStore` supplied (`chat.storage_unsupported`). The same conditions also fail closed at turn time.
- **New error code `chat.budget_unsupported`** — an injected store cannot aggregate the stored turns needed to enforce a configured `budget`. Raised instead of silently leaving a cap unenforced. This is about cap **enforcement** only: AI cost recording (`costContext`, the cost tracker, `onAICostRecorded`) lives in `@plumbus/core`'s AI service, reads nothing from `ChatSession`/`ChatTurn`, and is unaffected by an injected store. Unreachable unless a `sessionStore` is injected.

### Changed

- **Path A `frameworkExecuteOnConfirm` (accepted but RESERVED — not yet enforced).** `policy.action` accepts `frameworkExecuteOnConfirm`, but it is **reserved and not enforced in this release** — no code path reads it. Path A confirm remains **decision-only** regardless of its value: validate, mark confirmed, emit events, no side effects (unchanged historical behavior). Whether a confirm performs framework execution is gated by the request's `execute` flag, not this field. The knob is reserved so a future release can enable framework execution without a schema break.
- `actionGuard` counts pending actions through `ChatSessionStore.countActivePendingActions` instead of reaching `ctx.data` directly. The DB-backed default preserves the previous behavior exactly, including lazy expiry of lapsed rows.
- `chat.storage_unsupported` gains a second trigger. It already fired when a store adapter lacked a conditional-write path; it is now also raised when a chat that can request confirmations runs on an injected `sessionStore` with no `conversationStore`. The original trigger is unchanged.
- Internal signatures widened with an optional store parameter: `checkBudgetPreflight`, `maybeSummarize`, `loadHistoryWindow`. None are exported from the package barrel or `/testing`.

### Requires

- **Prompt re-export.** Re-export `chatToolRoundPrompt` (`chat.toolRound`) and `chatScopeCheckPrompt` (`chat.scopeCheck`) from `@plumbus/chat` into `app/prompts/` so directory discovery registers them (same one-time wiring as `chat.turn`). Path B fails at startup with `chat.prompt_not_registered` if either is absent. The `createChatRegistry` used to enforce this prompt-registration check is wired at `registerChatRoutes`, so the check runs during route registration.
- **`@plumbus/core` ≥ 0.6.11** with the provider tool protocol, `runToolLoop`, `EntityIndexDefinition.unique`, and the conditional/transactional repository write path (see `@plumbus/core` changelog). The declared peer string stays `0.5.x || 0.6.x` (ecosystem literal), but **0.1.11 is not usable below 0.6.11** — `runChatTurn` loads those APIs on the default path.
- Peer ranges for `@plumbus/knowledge-base` stay `^0.1.0`. Injectable session-store parameters are optional; apps that inject nothing keep the previous DB-backed path.

### Breaking

- **`chatConfirmAction` input/output shape changed.** Input is now `{ actionId, chatName, decision: 'confirm' | 'reject', inputSchemaHash, toolBindingHash, execute }` and output is `{ decisionRecorded, pendingStatus, executionStatus, events }`. The prior 0.1.10 input `{ actionId, schemaHash, execute }` / output `{ executed }` is **superseded**. Real-world impact is minimal — the prior 0.1.10 handler was a non-executing stub with no shipped caller — but the wire shape did change, so any code constructing the old input or reading `executed` must migrate.

### Notes

- **Session-store seam is additive.** Every new `sessionStore` parameter is optional and every behavior change is gated on `opts.sessionStore` being supplied, which no existing caller does — so applications that inject nothing take the previous code path. `GuardState` gained an optional `sessionStore` field, which is source-compatible for consumer-authored guards.

### Migration

- **Run migrations.** Existing persisted-chat apps must run:

  ```bash
  plumbus migrate generate && plumbus migrate apply
  ```

  The schema change is **additive**: the new `chat_pending_action` columns (`input_schema_hash`, `tool_binding_hash`) are `NOT NULL DEFAULT ''`, the legacy `schema_hash` column is **retained**, and a new `UNIQUE` index is added on `chat_turn (session_id, ordinal)`. No backfill is needed. The unique index can fail to create if a pre-existing high-concurrency `chat_turn` table already holds duplicate `(session_id, ordinal)` rows — dedupe those rows first, then re-apply. Entity-by-entity DDL and a duplicate-detection query: [`docs/chat/confirmation-persistence.md`](../../docs/chat/confirmation-persistence.md).
- **Optional session-store adoption.** To adopt the seam, implement `ChatSessionStore` and pass it as `runChatTurn(ctx, args, { sessionStore })` or `registerChatRoutes(..., { sessionStore })`.

## 0.1.10

### Breaking behavior changes

Documented knobs enforce when set — no soft/legacy dual mode. See [Migration stance](../../docs/upgrading-contract-alignment.md#migration-stance-locked).

- **C7 — Budget enforcement:** `perTurn` tokens/cost, DB-backed `perSession.userMessages`, `actions.perSession`, and `provenance.minSources` are enforced. Ephemeral `userMessages` cap unchanged. Unset knobs remain unlimited.
- **C10 — Audience auto-filter:** When `policy.audience` is set, `ragContext` without `filter` applies `{ audience }` retrieve metadata (opt out: `parentChatAudiencePolicy: false`).

### Behavior fixes

- **C6 — Action-confirm schema hash v2:** Pending actions store `v2:` + sha256 of capability input schema via `ctx.capabilities.describe`; confirm rejects schema drift (`chat.action_schema_changed`). Legacy unprefixed hashes keep echo-compare. Invalid propose-time input is blocked (`chat.action_input_invalid`). `chatConfirmAction` validates and updates status but does not execute the target capability; decline is idempotent for missing/already-rejected/expired rows and emits `chat.action.rejected` only when a row is newly rejected (no forged/duplicate events). Ownership is checked before hash/expiry mutations. `chat.action.confirmed` / `chat.action.rejected` events are declared on the capability; `chatActionRejectedEvent` is exported for consumers.
- **C8 — Behavioral cooldowns:** `windowSeconds`, `guardFailure`, and `budget` triggers honored; user-scoped keys merge across recent sessions (`*:user:*` only — fresher cross-session user keys override stale local copies; session-scoped cooldowns from other sessions do not bleed).
- **C9 — `policy.reply.locale`:** Threaded into `buildSystemPrompt` (`auto` vs forced locale anchor).
- **C11 — Custom prompt base-field warning:** `defineChat` warns at define-time when a custom prompt output omits required chat base fields.
- **C12 — Context source timeout:** Per-source timeout (default 5s, overridable via `contextResolution.perSourceTimeoutMs`) skips slow sources with a `ctx.logger.warn` when `onError: 'skip'`.
- **Pre-turn guard cooldowns:** Pre-turn block paths record behavioral cooldown triggers before ending the turn (except `cooldown_active` itself, which does not re-extend the lockout).
- **Action-guard describe fallback:** When `ctx.capabilities.describe` is unavailable, propose uses a legacy payload hash and emits a console warning.
- **`ChatPendingActionRepo.findMany`:** Required when `budget.actions.perSession` is set (custom repo implementers must provide it).

### Notes (core AI security)

Chat turns call `ctx.ai.generate*` on the same AI service as capabilities. AI prompt security activates only when the app configures `aiProviders.security` or `AI_SECURITY_*` env vars — there is no automatic scanning without that config.

## 0.1.9

### Changed

- Peer dependency `@plumbus/core` corrected to `0.5.x || 0.6.x` so npm accepts `@plumbus/core` **0.6.x** (`^0.5.0 <0.7.0` only matched 0.5.x under npm semver).

## 0.1.8

### Changed

- Peer dependency `@plumbus/core` widened to `^0.5.0 <0.7.0` so chat installs alongside `@plumbus/core` **0.6.x** (voice/media cost ledger release).

## 0.1.7

### Changed

- Peer dependency `@plumbus/core` updated to `^0.5.0 <0.6.0` for the **0.5.0** release (workers/queues, canonical capability names, flow auth snapshot).

## 0.1.6

### Documentation

- README ecosystem table lists `@plumbus/api` (partner external API add-on).

## 0.1.4 — 2026-05-26

- `TurnContext.contextTokenBudget` and `TurnContext.userMessage` stamped in `run-turn.ts` before context resolution (registry-backed knowledge scope packing and RAG query plumbing).
- **Breaking:** direct-RAG helper renamed to `ragContext` (was `knowledgeContext({ corpus, query })`).
- New registry-backed `knowledgeContext({ registry, source, scopeFromTurn?, queryFromTurn?, tier? })` — optional peer on `@plumbus/knowledge-base@^0.1.0`.
- Deprecated `knowledgeContextLegacy` alias (= `ragContext`) for one minor; removal in v0.2.
- `knowledgeContext({ tier: 'tools' })` throws `knowledge.chat_tier_not_supported` at construction (tier 2 not executed in v0.1.4).
- `staticContextFromTranslations` marked `@deprecated`; use `translationCatalog` + registry-backed `knowledgeContext`.

| Package | Version | Relationship |
|---|---:|---|
| `@plumbus/knowledge-base` | `0.1.0` | New optional package |
| `@plumbus/chat` | `0.1.4` | Adds registry-backed `knowledgeContext` |
| `@plumbus/core` | `^0.4.0 <0.5.0` | Required peer of KB |

## 0.1.3 — 2026-05-25

- `runChatTurn` auto-creates the `chat_session` row when `loadSession` returns null AND `saveToDb: true`. Lets consumers ship client-generated session UUIDs without a separate bootstrap capability (`chatStart`). Identity (`userId`, `tenantId`, `audience`, `locale`, `chatName`) comes from `ctx.auth` + the request. **Breaking semantic** (no API break): the `chat.session_not_found` event no longer fires under normal operation — only on `loadSession` errors. Consumers that relied on the failure signal should switch to checking `getOrCreateSession` directly.
- New export: `getOrCreateSession(ctx, args)` — idempotent session bootstrap with caller-supplied id. Handles primary-key race (concurrent first-turns) via try/re-load. Use directly if you want explicit control vs. letting `runChatTurn` do it for you.

## 0.1.2 — 2026-05-25

- `defineChat({ persistence: { saveToDb?: boolean } })` — opt out of all server-side DB writes for ephemeral chat surfaces (in-product help widgets, public marketing chats). When `saveToDb: false`, the runtime skips `loadSession`, `aggregateTurnCount`, `checkBudgetPreflight`, `maybeSummarize`, and both `appendTurn` calls. Session is synthesized from the request; client owns sessionId generation. Cost recording via `onAICostRecorded` is unchanged. Default remains `true` (fully backward compatible — flipping back to `true` resumes writing to the existing chat tables).
- `saveToDb: false` enforces `messageContent: 'client'` and rejects `policy.action.allowedCapabilities` at `defineChat` validation (no chat_turn row to hold content; no chat_pending_action row to survive across requests).
- `clientHistory` wire shape extended: each message now carries an optional `refusalReason` field. Lets the server-side behavioral cooldown guard enforce policy from the client-supplied history when there's no `chat_session.behavioral_state` to read from. Backward compatible (the field is optional).
- `behavioralPreGuard` branches on `saveToDb`: reads DB state when true; reads `clientHistory` when false. Refusal cooldown semantics in ephemeral mode: "last N assistant messages are all refusals → block + emit `chat.cooldown_active` notice with `retryAfterSeconds`."
- `behavioralPostGuard` is a no-op when `saveToDb: false` (nothing to persist — next turn's clientHistory re-supplies the state).
- `budget.perSession.userMessages` works in ephemeral mode by counting user-role messages in `clientHistory + 1`. Per-tenant / per-user / per-day budgets still require `saveToDb: true`.
- `GuardState` gained `saveToDb?: boolean` and `clientHistory?` fields so custom guards can branch on persistence mode and read the wire history.

## 0.1.1 — 2026-05-19

- `defineChat({ streaming?: boolean })` — opt-in JSON `{ events }` responses when `streaming: false`.
- `turn.completed` events include optional `inScope`, `refusalReason`, and `sources`.
- `registerChatRoutes` opts: `authCookieNames`, `audienceTenantOverride` (auth spread), `beforeTurn`, `afterTurn`.
- Turn body schema uses `.passthrough()` for consumer fields (`projectId`, `currentPath`).

## Unreleased — v0.2 features (preview, NOT shipped)

The following landed in source ahead of the v0.2 gate but are not part of v0.1
and have not been tagged. They live in the package because they were built as
part of one Phase but the gate is real: per the implementation plan, a real
consumer (e.g. a production help-bot migration) must stress v0.1 in production
before v0.2 ships, so the eval scenarios are informed by actual failures rather
than synthetic guesses. Treat the surface below as unstable until v0.2 is
tagged.

- Evaluation framework: `defineChatEvaluation`, `runChatEvaluation`,
  `TraceRecorder`, three reference evals exercising audience filter,
  scope-classifier refusal, and action confirmation.
- Observability events: `chat.turn.completed`, `chat.action.confirmed`,
  `chat.refusal.recorded` (emitted via `defineEvent`).
- Package instructions under `instructions/`.

## 0.1.0 — 2026-05-19

Initial release. v0.1 ships the runtime needed to replace any per-app one-off
chat surface end-to-end.

### Added

- `defineChat({ instructions, context, policy, budget, history, persistence,
  exposeAs, prompt? })` — declarative chat configuration with Zod validation.
- Context sources: `knowledgeContext` (wraps `ctx.ai.retrieve` against a
  registered RAG corpus), `capabilityContext` (calls a read capability per
  turn, rejects write-effect capabilities at construction time),
  `staticContext` (inline structured items), `staticContextFromTranslations`
  (built from i18n catalogs so prompt labels don't drift from translations).
- Policy guards: `audience`, `locale`, `behavioral` cooldowns,
  `scope-classifier` (single-call structured-output), `privacy.redact`,
  `provenance` (validates citations against runtime-issued handles),
  `action` (capability-backed write with `requireConfirmation`).
- Budgets: per-turn, per-session, per-user, per-tenant, context-tokens, action
  count, per-turn timeout.
- Session entities: `ChatSession`, `ChatTurn`, `ChatPendingAction`. Per-session
  message-content persistence is opt-out via
  `persistence: { messageContent: 'client' }` (Decision 0009).
- `runChatTurn` orchestrator emitting a typed event stream: `turn.started`,
  `source.added`, `notice`, `message.delta`, `confirmation_required`,
  `turn.completed`, `turn.failed`. Stream falls back to non-streaming
  `generateWithUsage` only when the provider never delivers a validated `done`
  payload — refusals (`inScope: false`, empty `answer`) do not double-charge.
- Capabilities: `chatTurn`, `chatConfirmAction`, `chatListTurns`.
- Generic `chat.turn` prompt with structured output (`inScope`, `answer`,
  `refusalReason`, `citedSources`, `requestedAction`). Per-chat prompt
  overrides via `defineChat({ prompt })` (Decision 0008).
- Client-history wire protocol for `client` persistence chats: turn body
  carries `clientHistory: Array<{role, content}>`, capped server-side at 20
  messages × 4000 chars with a 400 + `chat.client_history_too_large` rejection
  (Task 7.4b).
- Provenance: model never invents source IDs; runtime issues handles
  (`src_a`, `src_b`, ...), validates citations on output, persists only the
  cited subset on `ChatTurnRow.sources`.

### Dependencies

- Requires `@plumbus/core ^0.4.0 <0.5.0`. Zod is imported from
  `@plumbus/core/zod` (not a direct dep).
- Core change landed before this release: `ctx.ai.retrieve({ corpus?, query,
  filter?, ... })` (Decision 0010).
