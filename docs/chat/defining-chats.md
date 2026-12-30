# Defining chats

A chat is declared once with `defineChat({...})`. The config is validated with Zod and frozen — runtime errors come from your handlers and guards, not from accepting bad configs.

## Minimal config

```ts
import { defineChat, ragContext } from '@plumbus/chat';

export const helpChat = defineChat({
  name: 'help',
  access: { roles: ['user'] },
  instructions: [
    'You are the AcmeApp help assistant.',
    'Answer questions about how to use the product.',
    'You DO NOT perform actions on behalf of the user.',
  ],
  context: [
    ragContext({
      corpus: 'product-docs',
      query: (turnCtx) => turnCtx.userMessage ?? '',
    }),
  ],
  policy: {
    audience: { roles: ['user', 'admin'], mode: 'strict' },
    scope: { description: 'Help with AcmeApp product usage only.' },
  },
  budget: { perSession: { userMessages: 35 } },
});
```

`name` and `access` are the only required fields. Everything else has a sensible default.

## Budget enforcement

All knobs below are enforced in `runChatTurn` / `checkBudgetPreflight` unless noted.

| Knob | When checked | On breach |
|---|---|---|
| `perSession.turns`, `tokens`, `costUsd`, `userMessages` | Pre-turn (`checkBudgetPreflight`) when `saveToDb: true` | `chat.budget_exceeded` before model call |
| `perSession.userMessages` | Pre-turn inline when `saveToDb: false` | Counts user messages in `clientHistory + 1` |
| `perUser.*`, `perTenant.costUsdPerDay` | Pre-turn aggregates | `chat.budget_exceeded` |
| `perTurn.tokens`, `perTurn.costUsd` | Post-generation, before `message.delta` | `notice` + `turn.failed`; answer suppressed |
| `contextTokens` | After context resolution | `trimContextToBudget` drops items |
| `actions.perSession` | Post-turn in `action-guard` | Blocks new pending actions |
| `timeout.perTurnSeconds` | Model call `AbortSignal` | Provider timeout |

`perUser.*` caps count the user's turns in the session's tenant only: a user who belongs to several tenants has a separate per-user allowance in each, and usage in one tenant never counts against another. A session without a tenant (missing, `null` or `''`) counts all of the user's turns.

`provenance.minSources` is enforced in the provenance guard (not the budget enforcer).

Unset knobs remain unlimited. Apps that previously set limits expecting silent no-ops will now see hard failures — see [upgrading-contract-alignment.md](../upgrading-contract-alignment.md#4-chat-budget-knobs-enforced-c7).

### Budget aggregation & pre-turn query concurrency

- **SQL budget aggregation (`aggregate()`):** `aggregateForBudget` pushes `SUM` / `COUNT` / `GROUP BY role, tenantId` directly to the database via `Repository.aggregate()` (returning at most 3 rows per tenant instead of hydrating every `ChatTurn` row) and counts only the requested tenant's groups, so tenant isolation holds even under `bypassTenantScope`. Custom repositories that do not implement `aggregate()`, and turns stored without a `tenantId`, use projected `findManyFields()` / `findMany()` with tenant filtering preserved.
- **Concurrent budget scopes & fail-closed validation:** `evaluateBudgetPreflight` evaluates all configured scopes (`perSession`, `perUser.turnsPerHour`, `perUser` daily, `perTenant.costUsdPerDay`) concurrently via `Promise.all` while checking violations in strict deterministic priority order (`perSession` → `perUser` hourly → `perUser` daily → `perTenant` daily). Every requested aggregate result is schema-validated (rejecting `null`, `undefined`, `NaN`, negative, or malformed shapes) and any rejection or invalid aggregate fails the turn closed before context resolution or model invocation.
- **Strict pipeline order (`budget → guards → context`):** Read-only pre-turn database queries (budget scopes, history window / summarization turn list, and turn count when not already satisfied by `perSession` aggregation) overlap concurrently, while context sources (`resolveContextSources`, including paid RAG retrieval) execute only after budget preflight and pre-turn guards approve the turn and pass the authoritative turn `ordinal`.
- **Composite tenant indexes:** `chatTurnEntity` declares `['tenantId', 'recordedAt']` and `['tenantId', 'userId', 'recordedAt']`, and `chatSessionEntity` declares `['tenantId', 'userId', 'lastTurnAt']`. See [confirmation-persistence.md](./confirmation-persistence.md#composite-tenant-indexes-migration) for migration steps and large-table index creation guidance.

## Full config shape

```ts
defineChat({
  name: 'billingChat',                       // unique within the app
  description?: 'Conversational billing help', // for docs / AI Config admin UI

  access: {                                   // standard Plumbus AccessPolicy
    roles: ['user'],
    tenantScoped: true,
  },

  instructions?: [                            // joined with '\n' into the system prompt
    'You are a billing assistant.',
    'You only answer about the calling user\'s own billing.',
  ],

  context?: [                                 // see context-sources below
    capabilityContext(getOwnBillingStatus),
    ragContext({ corpus: 'billing-docs', query: (t) => t.userMessage ?? '' }),
  ],

  actions?: ['openSupportTicket'],            // capability names enabled for action-guard

  policy?: {
    audience?:    { roles, default?, mode: 'strict' | 'permissive' },
    scope?:       { description?, classifier?: 'inline', locales?: ['en','he'] },
    reply?:       { locale: 'auto' | 'en' | 'he' | ... },
    privacy?:     { redact: ['ssn', 'cardNumber'] },
    provenance?:  { required: true, minSources?: 1 },
    behavioral?:  { cooldowns: [{ trigger, count, durationSeconds, scope }] },
    action?:      { allowedCapabilities: ['openSupportTicket'], frameworkExecuteOnConfirm?: false },  // Path A is decision-only; frameworkExecuteOnConfirm is reserved / not yet enforced (no code reads it)
    toolCalling?: {                           // Path B — provider-native tool calling (see below)
      enabled: true,
      capabilities?: ['openSupportTicket'],   // capability tools (confirm/auto per binding)
      autoStartFlows?: ['refundFlow'],        // flow tools, bound flow__<name>
      ai?: {
        provider?: 'anthropic',
        model?: 'claude-sonnet-5',
        reasoning?: { mode: 'effort', effort: 'medium' },
      }, // optional per-call overrides
      includeNestedAiUsage?: boolean, // staged false; agent true
      orchestration?: 'staged' | 'agent',     // default staged
      scopePreflight?: true,                  // staged true; agent false
      readOnlyQueries?: false,                 // opt-in: kind:'query' caps with only data reads are auto tools
      maxToolRounds?: 5,                       // default 5, range 1..20
      maxTools?: 32,                           // default 32, range 1..64
      flowAwaitMs?: 10000,                     // default 10_000
      flowPollIntervalMs?: 250,                // default 250
      flowAwaitBudgetMsPerTurn?: 15000,        // default 15_000; 0 disables flow polling
      maxFlowStartsPerTurn?: 2,                // default 2, range 0..20
      confirmationTtlMs?: 900000,              // default 900_000 (15 min)
    },
    custom?:      [myGuard],                  // run after built-ins
  },

  budget?: {
    perTurn?:     { tokens?: 6000, costUsd?: 0.05 },
    perSession?:  { turns?: 60, userMessages?: 35, tokens?: 200000, costUsd?: 1.50 },
    perUser?:     { turnsPerHour?: 60, turnsPerDay?: 600, costUsdPerDay?: 5 },
    perTenant?:   { costUsdPerDay?: 1000 },
    contextTokens?: 8000,
    actions?:     { perSession?: 5 },
    timeout?:     { perTurnSeconds?: 120 },
  },

  history?: {
    includeLastTurns?: 8,                     // newest N turns sent as history (server-persistence chats)
    summarize?: {                             // opt-in older-turn compression (off without thresholdTurns)
      strategy: 'rolling',
      thresholdTurns: 20,
      targetTokens: 800,
      locale?: 'conversation',                // default: policy.reply.locale, else the session locale
    } | false,                                // false: explicitly off
  },

  clientActions?: {                           // opt-in UI moves the page carries out (see below)
    schema: z.object({ kind: z.literal('openPage'), pageId: z.string() }),
    maxPerReply?: 1,                          // default 1, range 1..10
  },

  persistence?: {                             // Decision 0009
    messageContent: 'server' | 'client',      // default 'server'
    saveToDb?: boolean,                       // default true (see "Persistence mode")
  },

  exposeAs?: 'sse' | 'capability' | 'both',   // default 'sse' (see below)
  streaming?: boolean,                        // default true (SSE); false → JSON request/response
  streamDeltas?: boolean | {                  // default false; true/object streams monotonic prose deltas from structured JSON
    gate?: (partialOutput: unknown) => boolean,
    extractText?: (partialOutput: unknown) => string | null,
  },

  prompt?: customPrompt,                      // Decision 0008; defaults to generic chat.turn
});
```

## Per-chat prompt override (Decision 0008)

By default every chat runs through the generic `chat.turn` prompt — a short template that injects the system prompt + user message and asks for `{ inScope, answer, refusalReason, citedSources, requestedAction }` as structured output.

When that's not enough (long domain-specific system body, custom AI Config admin overrides, extended output fields), register your own `definePrompt` and pass it:

```ts
import { definePrompt } from '@plumbus/core';
import { z } from '@plumbus/core/zod';

const helpBotPrompt = definePrompt({
  name: 'help.chat',                          // gets its own AiConfig admin row
  domain: 'support',
  description: `You are the AcmeApp help bot. [...200 lines of system body...]`,
  input: z.object({ systemPrompt: z.string(), userMessage: z.string() }),
  output: z.object({
    inScope: z.boolean(),                     // base fields are mandatory
    answer: z.string(),
    refusalReason: z.enum(['off_topic', 'unsafe', 'asking_for_action', 'pii_request']).nullable(),
    citedSources: z.array(z.string()),
    requestedAction: z.unknown().nullable(),
    // Extra fields are OK — runtime ignores what it doesn't recognise.
    suggestedNextStep: z.string().optional(),
  }),
  model: { temperature: 0.3, maxTokens: 800 },
});

export const helpChat = defineChat({
  name: 'help',
  access: { roles: ['user'] },
  prompt: helpBotPrompt,
  // ... rest of config
});
```

**The five base output fields are required for staged chats** — the runtime's scope, provenance, and action guards depend on them. Custom fields can be added freely. Agent tool orchestration is the explicit exception: it requires a custom plain-text prompt and synthesizes the policy envelope.

### A prompt that names its own answer text (`answerOf`)

A custom prompt whose output carries the reply in its own shape — parts, sections, a structured layout — need not also write a flat `answer`. Give the chat `answerOf(output) => string`:

```ts
export const lessonChat = defineChat({
  name: 'lesson',
  access: { roles: ['student'] },
  prompt: lessonReplyPrompt, // output: { inScope, parts: [...], refusalReason, citedSources, requestedAction }
  answerOf: (output) => (output as LessonReply).parts.map(textOfPart).join('\n'),
});
```

- The runtime streams, guards, validates (`reply.text`) and persists the text `answerOf` returns; `reply.modelOutput` still carries the whole output for `validateReply`.
- It is called with the validated output of every completion of the prompt: the turn, each regeneration, the answer after a confirmed tool, and the agent's final answer in `orchestration: 'agent'` (instead of its `content`).
- `defineChat` then no longer warns that `answer` is missing (the other base fields are still checked), and rejects `answerOf` without a `prompt`.
- It must return a string: anything else (or a throw) fails the turn with `chat.turn_error`.
- Without `answerOf`, the base `answer` field is used, as before.

### Incremental structured-output streaming (`streamDeltas`)

By default, structured-output chats buffer the JSON response and emit a single `message.delta` on `done`. Opt in with `streamDeltas: true` (or `{ gate?, extractText? }`) to parse partial JSON snapshots as tokens arrive and emit monotonic `message.delta` chunks immediately:

```ts
export const helpChat = defineChat({
  name: 'help',
  access: { roles: ['user'] },
  prompt: structuredHelpPrompt,
  answerOf: (output) => (output as StructuredReply).parts.map((p) => p.text).join('\n'),
  streamDeltas: {
    // Hold streaming until leading safety/classification fields have parsed.
    gate: (partial) => (partial as { classification?: { safe?: boolean } })?.classification?.safe === true,
  },
});
```

- When `extractText` is omitted, the runtime reads `answerOf(partial)` (if declared) or `partial.answer`.
- Only strictly growing prefixes are emitted; **deltas stream before post-turn guards and `validateReply` run**. If a guard, per-turn budget, or `validateReply` later rewrites, withdraws, or replaces the reply, the runtime emits `message.replaced` so clients reconcile the bubble — but the user may briefly see unvalidated prose unless `streamDeltas.gate` holds back streaming until safety/classification fields pass (or `streamDeltas` stays `false`).
- Re-parsing is bounded. The default `partial.answer` path decodes the answer string incrementally and never re-parses. A custom `extractText` / `answerOf`, and a `gate` that has not opened yet, repair and parse the whole buffered response: on every chunk while it is at most 4096 characters, and beyond that once it has grown by one eighth since the last parse, so the total parse work stays linear in the response size however small the provider's deltas are. On `done` the runtime runs the deferred parse and emits the remaining prose, so the streamed text at the end is the same as with a parse per chunk.
- `turn.completed.usage` (`ChatUsage`) forwards provider-reported `cachedInputTokens`, `cacheWriteTokens`, and `reasoningTokens` alongside `tokensIn` and `tokensOut` (leaving unreported optional fields absent).

## Provider-native tool calling (`policy.toolCalling`, Path B)

`policy.toolCalling` turns capabilities and flows into provider-native tools the model
calls over a bounded per-turn loop, instead of the single-shot `requestedAction` field
(Path A). The two paths coexist; Path B is opt-in.

```ts
export const supportChat = defineChat({
  name: 'support',
  access: { roles: ['user'] },
  policy: {
    toolCalling: {
      enabled: true,
      // Canonical `<domain>.<name>`; the model sees the bare names (lookupOrder, …).
      capabilities: ['orders.lookupOrder', 'support.openSupportTicket'],
      autoStartFlows: ['issueRefund'],
      ai: {
        provider: 'anthropic',
        model: 'claude-sonnet-5',
        reasoning: { mode: 'effort', effort: 'medium' },
      }, // optional
      orchestration: 'staged', // or 'agent' with a custom plain-text prompt
      scopePreflight: true,    // agent mode defaults false
      maxToolRounds: 5,
    },
  },
});
```

Requirements and behavior:

- **Prompts must be registered (step a).** Re-export `chatToolRoundPrompt` and
  `chatScopeCheckPrompt` from `@plumbus/chat` into `app/prompts/` so directory discovery
  registers `chat.toolRound` and `chat.scopeCheck` (same one-time wiring as `chat.turn`).
  If either is missing, the first Path B turn fails with `chat.prompt_not_registered`
  (a per-turn `turn.failed`, not a boot-time error).
- **Chat registry must be wired (step b).** Build `createChatRegistry(promptRegistry)` from
  the runtime `PromptRegistry` and pass it as the `chatRegistry` opt of
  `registerChatRoutes(app, config, chats, { store, chatRegistry })`. Without it Path B
  cannot resolve `chat.toolRound` / `chat.scopeCheck`, so the first turn fails the same way.
- **Storage must be transactional.** Path B uses the lease-based `ChatConversationStore`
  and a unique `(sessionId, ordinal)` index. Adapters without a conditional/transactional
  write path fail closed at startup with `chat.storage_unsupported`.
- **Auto vs confirm.** Auto-mode tools execute inline through the capability pipeline
  (access policy still enforced). Confirm-mode tools pause the turn with
  `confirmation_required`; the client commits with `POST /chat/:name/confirm`, which
  executes the tool and resumes the turn for a single answer-only completion (no further
  tool rounds or nested confirmation).
- **Flows** are bound as `flow__<flowName>` tools (portable grammar, flow names ≤ 57
  chars). `maxFlowStartsPerTurn` and `flowAwaitBudgetMsPerTurn` bound the work per turn.
- **Round limit** is non-fatal: at `maxToolRounds` the runtime makes one final tool-less
  model call and emits a `chat.tool_round_limit` notice.
- **Chat does not use core's `runToolLoop`** — the chat loop default is `maxToolRounds: 5`;
  core's `runToolLoop` default (8, hard cap 20) is for capability authors.
- **Agent orchestration.** Set `orchestration: 'agent'` on a chat with a custom plain-text prompt when that same domain agent should decide whether to call a tool and answer. With the default `scopePreflight:false`, no package tool prompts or `ChatRegistry` are required. A no-tool turn is one call; a tool turn continues the same prompt with the observation. Use staged mode when the five-field structured policy output, scope preflight, or provenance is required.
- **Tool AI configuration.** `toolCalling.ai.provider`, `.model`, and `.reasoning` override tool selection/continuation calls. Omit them to inherit prompt/dynamic overrides. `reasoning:null` restores provider default and clears inherited new or legacy reasoning controls; otherwise use `disabled`, `effort`, or token `budget`. Translation belongs to core provider adapters, and Chat never rewrites configuration based on model names.
- **Nested AI accounting.** `toolCalling.includeNestedAiUsage` controls whether AI calls inside auto tools count toward the logical Chat turn and its budgets. Existing staged behavior defaults false; agent orchestration defaults true.

Full error/status semantics: [policies.md → Tool calling (Path B)](./policies.md#tool-calling-path-b).
Design rationale: [design/tool-calling.md](./design/tool-calling.md).

## `exposeAs` — controlling the public surface

Plumbus auto-routes every capability. Chat needs a streaming SSE wire too. `exposeAs` resolves the conflict:

| Value | What gets registered | When to use |
|---|---|---|
| `'sse'` (default) | Only `POST /chat/:name/turn` (SSE). No JSON chat-turn capability route is registered. | Almost always. Browser clients want SSE. |
| `'capability'` | No SSE route. The app must register `createChatTurnCapability(chat)` separately; core auto-routes it at `/api/chat/chat-turn-<name>`. | Server-to-server scripted clients, integration tests, agents that don't need streaming. |
| `'both'` | SSE route plus whatever capability routes the app registers. | Rare. Document explicitly why. |

## Persistence mode (Decision 0009)

Two independent knobs sit under `persistence`. `messageContent` controls where the prose lives; `saveToDb` controls whether the runtime writes to the chat tables at all.

### `persistence.messageContent`

| `messageContent` | What's stored server-side | Client responsibility |
|---|---|---|
| `'server'` (default) | Full message content on `ChatTurnRow.content`, plus metadata | Just render messages from SSE events |
| `'client'` | Empty string on `ChatTurnRow.content`. Metadata still persisted (token counts, refusal reasons, abuse counters, cost) | Send the last 20 turns as `clientHistory` on every `POST /chat/:name/turn` so the model has context |

The 20-message cap mirrors the server's `CLIENT_HISTORY_MAX_MESSAGES`. The server validates and rejects oversized payloads with `400 + chat.client_history_too_large`. **Client-sent history is NOT authoritative** — abuse limits, budgets, cooldowns all compute from the always-persisted metadata. A malicious client can lie about its conversation prose but cannot inflate its own limits.

Pick `'server'` for audit + cross-device continuity (the default). Pick `'client'` for privacy-sensitive chats where you don't want message text in the DB at all.

### `persistence.saveToDb`

`saveToDb` controls whether the runtime writes to the chat tables at all. Default `true`.

| `saveToDb` | Chat-table writes | Cooldowns / budgets enforced from | Use case |
|---|---|---|---|
| `true` (default) | `chat_session` + `chat_turn` + `chat_pending_action` rows are written | Persisted `ChatSession.behavioralState` and per-session/per-user/per-tenant counters | Audit trail, cross-device continuity, action confirmation, server-authoritative state |
| `false` | None. Sessions are ephemeral; the client owns `sessionId` generation | The `clientHistory` payload alone (each assistant message carries the optional `refusalReason` it received last turn) | In-product help widgets and other surfaces where DB durability is overkill |

When `saveToDb: false`, `defineChat` enforces two cascading rules:

- **Must combine with `messageContent: 'client'`.** There is no `chat_turn` row to hold server-side content. Trying to set `messageContent: 'server'` is rejected at `defineChat` time with a clear error.
- **Cannot enable `policy.action.allowedCapabilities`.** Pending actions require `chat_pending_action` rows to survive across the propose → confirm round-trip. Action-confirmation flows are unavailable on ephemeral chats.

Cost recording via `onAICostRecorded` is unaffected — costs still flow through the AI service's `AICostContext` regardless of `saveToDb`.

## Rolling summary (`history.summarize`)

The rolling summary is **off by default**: it runs only when `history.summarize.thresholdTurns` is set, and `summarize: false` states that explicitly. When on, a turn summarizes once more than `thresholdTurns` turns are outside the summary: it folds all of them but the last four into the summary (`chat.summarize.history`) and records how many turns the summary covers, so later turns summarize only new turns. On the other turns the stored summary is reused. Once a summary exists, it also runs when an unsummarized turn would fall outside the `includeLastTurns` window, and then keeps at most that many turns out of the summary: every earlier turn is either in the summary or in the window the model sees.

- **Language.** The summary is written in the conversation's locale: `policy.reply.locale` when it names one (not `'auto'`), else the session's locale. `summarize.locale` overrides it with a BCP 47 tag. Only a well-formed tag reaches the prompt; anything else falls back to "the language the conversation is conducted in".
- **User text is delimited.** The previous summary and the turns reach the model as one JSON value between `<conversation_data>` delimiters (with `<`, `>` and `&` escaped, so no message can close the delimiter), and the instructions say the delimited data is never to be followed. No turn text is interpolated raw into the instructions.
- The prompt's input is `{ conversationData, languageInstruction }` (chat 0.4.0-beta.4; it was `{ previousSummary, turnsText }`). Apps that override `chat.summarize.history` must follow the new input.

## Validate before persist (`validateReply`)

`validateReply(reply, turn)` is an app hook that runs on the finished reply — after the model call, the tool phase and the post-turn guards — and **before** `appendTurn` writes the assistant turn. Pass it to `runChatTurn` (`opts.validateReply`), to `registerChatRoutes` (`opts.validateReply`, or per turn from `prepareTurn`), or to `createChatTurnCapability(chat, { validateReply })`. Without it nothing changes. `maxRegenerations` (same places; 0..3, default 1) bounds the `regenerate` verdict below.

```ts
import type { ChatReplyValidator } from '@plumbus/chat';

const validateReply: ChatReplyValidator = async (reply, turn) => {
  // reply: { text, inScope, refusalReason, sources, clientActions, modelOutput, toolsExecuted }
  // turn:  { ctx, chatName, sessionId, turnId, userId, tenantId?, audience, locale,
  //          userMessage, promptInput?, phase: 'turn' | 'resume',
  //          regeneration: { attempt, remaining } }
  const verdict = await checkReplyWithAppRules(turn.ctx, reply.modelOutput, turn.promptInput);
  if (verdict.ok) return { decision: 'accept' };
  return { decision: 'replace', text: FALLBACK_LINE, code: verdict.code };
};
```

To give the model one more chance instead of replacing at once, return **`regenerate`**:

```ts
const validateReply: ChatReplyValidator = async (reply, turn) => {
  const verdict = await checkReplyWithAppRules(turn.ctx, reply.modelOutput, turn.promptInput);
  if (verdict.ok) {
    return turn.regeneration.attempt === 0
      ? { decision: 'accept' }
      : { decision: 'accept', code: `${firstCode}|retry-passed` }; // optional audit code
  }
  if (turn.regeneration.attempt === 0) firstCode = verdict.code;
  return {
    decision: 'regenerate',
    feedback: correctionFor(verdict), // app-written; the model reads it as the next user message
    code: verdict.code,
    fallback: { text: FALLBACK_LINE, code: `${firstCode}|retried:${verdict.code}` },
  };
};
```

- **accept** persists the reply as is; `clientActions` on the verdict replaces the actions read from the model output (validated and capped again).
- **accept** may also carry `code`: it is then recorded as the reply's moderation code (e.g. "passed after a regeneration").
- **replace** persists `text` instead and records `code` as the reply's moderation code (`turn.completed.moderation`, and `moderation` on the stored turn). Client actions are dropped unless the verdict gives them.
- **regenerate** asks the model again **within the same turn**: the same prompt, the same prompt input and history, and — as the next messages of the thread — the draft (the prompt's structured output as JSON, or the plain text) and the app's `feedback` as a user message. Earlier drafts and feedback of the same turn stay in the thread. The new reply goes through the post-turn guards and then `validateReply` again (`turn.regeneration.attempt` counts up, `remaining` down). A streamed turn shows the new draft with `message.replaced { text, code }` (the verdict's `code`), withdrawing the one before; a confirm resume shows nothing until the reply is accepted.
  - **Bounded.** `maxRegenerations` (default 1, at most 3) regenerations per turn. A `regenerate` past it ends in the verdict's **`fallback`**: `fallback.text` is persisted as with `replace`, with `fallback.code` (default: the verdict's `code`) as the moderation code. The fallback is required, so the turn always has an answer.
  - **A failed regeneration** (the provider, the deadline, a cap) also ends in the fallback, after a `notice` — `chat.regeneration_failed`, or `chat.budget_exceeded` when the call took the turn past `budget.perTurn`.
  - **Governed like the first call.** Each regeneration goes through `ctx.ai` (`streamGenerate`, falling back to `generateWithUsage`; agent orchestration: `generateWithUsage` on the agent's own thread, without tools; confirm resume: the continuation call) tagged `chat.<name>.regenerate`, so the AI service's cost ledger, caps and app-level AI wrappers apply. Its tokens and cost are added to the turn's `usage` / `cost` (and the stored turn), `budget.perTurn` is re-checked, and `turn.completed.regenerations` counts the calls.
  - A regeneration rewrites the reply; it never proposes an action (`requestedAction` is cleared), and tools are not called again — staged Path B regenerates the answer phase over the same tool results.
  - Write `feedback` from structured values your check produced (a code, a number), not from text read out of the draft.
- The streamed draft is withdrawn on the wire: whenever the persisted text differs from the streamed text, the runtime emits **`message.replaced { text, code }`** after the draft; clients replace the current assistant bubble with `text`. A post-turn guard that rewrites the answer (e.g. redaction) now also produces `message.replaced` with code `chat.reply_rewritten`.
- **Fail closed.** A validator that throws (or returns no valid verdict) fails the turn: nothing of it is persisted, `message.replaced` with an empty text and code `chat.reply_validation_failed` withdraws the draft, then `turn.failed` with the same code.
- `reply.modelOutput` is the prompt's whole validated output (server-only): the custom prompt's output in Path A / staged turns, the agent prompt's final output in `orchestration: 'agent'`, the continuation's output after a confirmation (`phase: 'resume'`; there `audience` and `locale` are empty strings).
- Only the accepted or replacement text is ever written by the runtime. A custom `ChatSessionStore` sees nothing of a failed, regenerated or replaced draft.

## Client actions (`clientActions`)

A reply can carry at most `maxPerReply` (default 1) **client actions**: structured, app-defined UI moves the page carries out — open a page, show a hint — with no extra model call and no server capability. They are distinct from server `actions` / tool calling, which run capabilities (with confirmation).

```ts
const assistantChat = defineChat({
  name: 'assistant',
  access: { roles: ['user'] },
  prompt: assistantTurnPrompt, // its output schema has `clientActions: z.array(...).nullable()`
  clientActions: {
    schema: z.discriminatedUnion('kind', [
      z.object({ kind: z.literal('openPage'), pageId: z.string() }),
      z.object({ kind: z.literal('showHint') }),
    ]),
    maxPerReply: 1,
  },
});
```

- The runtime reads the prompt output's `clientActions` array (the agent prompt's final output in agent mode), validates each item against `schema` (failures dropped with notice `chat.client_action_invalid`) and keeps the first `maxPerReply` (`chat.client_actions_truncated`).
- They travel on `turn.completed.clientActions` (always an array on chats that declare `clientActions`; absent otherwise) and are persisted with the assistant turn (`ChatTurnRow.clientActions`). `validateReply` can replace them (e.g. resolve a model handle into a real URL) or drop them.
- **Persistence.** Custom session stores receive `clientActions` and `moderation` on `appendTurn`. The DB-backed store keeps them only when the app registers **`chatTurnWithReplyMetadataEntity`** instead of `chatTurnEntity` and migrates (`plumbus migrate generate && plumbus migrate apply`; two optional JSON columns). Apps that keep `chatTurnEntity` need no migration; the two fields are then not stored.
- `@plumbus/chat-ui` puts them on the assistant message (`message.clientActions`); the page decides what to do with them.

## Serving chats over HTTP (`registerChatRoutes`)

`registerChatRoutes(app, routeConfig, chats, opts?)` registers one `POST /chat/:name/turn` route per chat. By default the route is SSE; set `streaming: false` on the chat to register a JSON request/response route at the same path instead.

The fourth argument is an optional `RegisterChatRoutesOpts`:

```ts
import { registerChatRoutes, type RegisterChatRoutesOpts } from '@plumbus/chat';

const opts: RegisterChatRoutesOpts = {
  authCookieNames: ['session', 'auth_token'],
  // Required with authCookieNames (0.9+): Origin + CSRF checks on cookie writes.
  csrfSecret: process.env.CHAT_CSRF_SECRET,
  externalBaseUrl: 'https://app.example.com',
  audienceTenantOverride: (audience, auth) =>
    audience === 'admin' ? auth.tenantId : undefined,
  beforeTurn: async (ctx, parsed, rawBody) => {
    if (parsed.userMessage.length > 4000) {
      return { error: { status: 400, body: { error: 'too long' } } };
    }
    return { userMessage: parsed.userMessage.trim() };
  },
  afterTurn: async (ctx, rawBody, events) => {
    ctx.logger.info('chat.turn.served', { count: events.length });
  },
};

registerChatRoutes(app, routeConfig, [helpChat, billingChat], opts);
```

| Option | When to use |
|---|---|
| `authCookieNames` | Browser callers ship the session token in a cookie rather than the `Authorization` header. Listed names are tried in order; the first non-empty cookie becomes `Bearer <value>`. |
| `audienceTenantOverride` | Public/multi-tenant chats where the audience implies a tenant the auth adapter couldn't infer (e.g. anonymous `audience: 'support'` → marketing tenant). Only applied when `auth.tenantId` is empty. |
| `beforeTurn` | Mutate the user message (sanitise, normalise) or short-circuit with a typed `{ error: { status, body } }` reply before any runtime work fires. |
| `afterTurn` | Observability / audit. Receives the full ordered `ChatEvent[]` after the turn completes (or after the SSE stream ends). Errors are swallowed with a `console.warn`; do not rely on this for correctness. |
| `chatRegistry` | Required for staged tool calling and agent mode with `scopePreflight:true`; supplies package-prompt registration status. Agent mode with preflight off does not need it. |
| `store` | A `ChatConversationStore`. Mounting it enables the `POST /chat/:name/confirm` route and switches the pre-turn live-pending check to the store's `inspectSession`. Required for tool confirmations. Without it, the pre-turn check falls back to reading `ctx.data` directly. Either way the check first resolves the session by id, caller (user and tenant) and chat: a session that is not the caller's reports no pending action, so its action id and expiry are never returned. Custom stores receive `{ owner, chatName }` as `inspectSession`'s third argument and should honor it the same way, comparing `owner.userId` and `owner.tenantId`. |
| `sessionStore` | A `ChatSessionStore`. Serves session and turn state from somewhere other than `ctx.data` — for deployments with no local database. Validated against every registered chat at registration time. Supplying it without `store` also **skips** the pre-turn live-pending probe, which would otherwise read `ctx.data`: a tier-1-only deployment cannot hold pending actions. See [session-store.md](./session-store.md). |
| `authenticator` | Replace the default credential resolution (Authorization header, then cookies). |
| `externalBaseUrl` + `csrfSecret` | Set both to enable exact-Origin and session-bound CSRF enforcement on cookie-authenticated writes. With `authCookieNames` set and either one missing, registration fails (0.9+). With `requireBrowserSecurity: false` it only logs a warning and cookie-authenticated `/turn` and `/confirm` are **not** checked for Origin or CSRF. |
| `requireBrowserSecurity` | Default `true` (0.9+): cookie auth (`authCookieNames`) without both `csrfSecret` and `externalBaseUrl` is a registration error. Set `false` to downgrade it to a warning — only when cookie-authenticated writes are protected another way (e.g. a proxy). |
| `abortOnDisconnect` | Default `false` (chat 0.3.5+). Set `true` to abort in-flight SSE streaming `/turn` LLM generation when the client disconnects. Non-streaming JSON `/turn` and `/confirm` routes are never aborted on client disconnect. |
| `requestContext` | Opt-in request-context seam: tenant binding from the request, dependency resolution through `routeConfig.resolveDependencies`, session liveness. See below. |
| `prepareTurn` | Per-turn, server-owned turn inputs: `promptInput`, `trustedHistory`, a per-turn `validateReply` and `maxRegenerations`; or `{ error }` to refuse. Runs after `beforeTurn`. |
| `validateReply` | Validate every finished reply (turns and confirm resumes) before it is persisted. See [Validate before persist](#validate-before-persist-validatereply). |
| `maxRegenerations` | How many `regenerate` verdicts one turn or resume acts on (0..3, default 1). |

### Request-context seam (`requestContext`, `prepareTurn`)

Apps that bind each request to a tenant themselves (for example from the hostname) and check that the caller's session is still live can serve a chat through these routes instead of calling `runChatTurn` programmatically. Every field is optional; without them the routes behave as before.

```ts
registerChatRoutes(app, routeConfig, [assistantChat], {
  requestContext: {
    // Either: run the same resolveDependencies seam capability routes use
    // (an app's tenant binding + liveness gates installed there run for chat too) …
    dependencies: 'route-config',
    // … and/or explicit hooks:
    bindTenant: async ({ request, auth }) => {
      const tenantId = await tenantForHostname(request.hostname);
      if (auth.tenantId && tenantId && auth.tenantId !== tenantId) {
        return { refuse: { status: 403, body: { error: { code: 'tenant-mismatch' } } } };
      }
      return { tenantId }; // undefined = unbound: tenant-scoped chats refuse
    },
    checkSession: async ({ ctx, auth }) => isSessionLive(ctx, auth),
  },
  prepareTurn: async ({ ctx, body, userMessage }) => ({
    promptInput: await buildAssistantPromptInput(ctx, body.sessionId, userMessage),
    validateReply: assistantReplyCheck, // per-turn closure over the same context
  }),
});
```

Order on `/turn` and `/confirm`: authenticate → body → browser Origin/CSRF → `bindTenant` → build dependencies → chat access → `checkSession` → pending-action check → `beforeTurn` → `prepareTurn` → turn.

| Field | Behavior |
|---|---|
| `dependencies: 'route-config'` | Build the request's context with `routeConfig.resolveDependencies(auth, { bypassTenantScope })` (falling back to `createDependencies` when the app has none). A thrown `PlumbusError` keeps its status and code; anything else is a 500. Chat access is then evaluated against the context's caller — after the resolver bound the tenant. Default `'create'`: `createDependencies(auth)` with access evaluated first, as before. |
| `bindTenant` | Returns `{ tenantId }` (replaces whatever the credential claimed; `undefined` clears it) or `{ refuse: { status, body } }`; a thrown `PlumbusError` maps to its status. When set, `audienceTenantOverride` is **not** applied — a request body field never chooses the tenant. Sessions and pending actions are bound to the tenant they were created in, so the same user in another tenant gets a session-not-found turn failure and 404 `chat.action_not_found` on `/confirm` — also for `tenantScoped: false` chats, whose repositories do not filter by tenant (see [confirmation-persistence.md](./confirmation-persistence.md#ownership-user-tenant-and-chat)). |
| `checkSession` | `true` continues; `false` refuses with 401 `{ error: { code: 'chat.session_not_live' } }`; a thrown `PlumbusError` maps to its status. Runs before any pending-action read or model call. |
| `prepareTurn` | Only what it returns reaches the prompt; request body fields are never copied into `promptInput`. A per-turn `validateReply` wins over the route-level one. |

## Examples

### Help bot (knowledge-grounded, audience-aware, no actions)

```ts
defineChat({
  name: 'help',
  access: { roles: ['user', 'admin'] },
  instructions: [/* product knowledge */],
  context: [
    ragContext({
      corpus: 'product-docs',
      query: (t) => t.userMessage ?? '',
      filter: (t) => ({ audience: t.audience, locale: t.locale }),
    }),
  ],
  policy: {
    audience: { roles: ['user', 'admin'], mode: 'strict' },
    reply: { locale: 'auto' },
    behavioral: { cooldowns: [
      { trigger: 'refusal', count: 3, durationSeconds: 30, scope: 'session' },
    ]},
    scope: { description: 'Help with this product only.' },
  },
  budget: { perSession: { userMessages: 35 } },
  persistence: { messageContent: 'client' },
});
```

### Billing chat (live data via capability, actions with confirmation)

```ts
defineChat({
  name: 'billing',
  access: { roles: ['user'] },
  instructions: ['You answer the calling user\'s own billing questions.'],
  context: [
    capabilityContext(getOwnBillingStatus),
    ragContext({ corpus: 'billing-docs', query: (t) => t.userMessage ?? '' }),
  ],
  actions: ['openSupportTicket'],
  policy: {
    audience: { roles: ['user'], mode: 'strict' },
    scope: { description: 'Caller\'s own billing only.' },
    provenance: { required: true },
    action: { allowedCapabilities: ['openSupportTicket'] },
  },
  budget: {
    perSession: { costUsd: 0.50 },
    perUser: { turnsPerDay: 50 },
    actions: { perSession: 2 },
  },
});
```

## Common pitfalls

- **`context: []` is allowed but warned.** Pure-model chats with no grounding are valid but uncommon. The warning fires at `defineChat` time; the runtime won't reject.
- **`capabilityContext` rejects write-effect capabilities at construction time.** If your capability has any `effects.data` or `effects.events`, it can't be used as a context source. Use it through `actions:` + `policy.action` instead so it goes through confirmation.
- **`audience.mode: 'strict'` requires `roles: ['user']`** at minimum. Empty roles in strict mode is a `defineChat` validation error.
- **The `chat.turn` prompt's output schema cannot be narrowed in a custom prompt** — only widened. Removing `inScope` would break the scope guard.

## End-to-end example: a complete help-bot

A real production help-bot exercises most of the framework. This example covers: multi-audience, multi-locale, refusal cooldown, RAG-grounded, translation-sync'd, abuse-capped, client-persistence, per-chat prompt with AI Config admin overrides.

```ts
// app/prompts/help-bot.prompt.ts
import { definePrompt } from '@plumbus/core';
import { z } from '@plumbus/core/zod';

export const helpBotPrompt = definePrompt({
  name: 'help.chat',
  domain: 'support',
  description: `You are the in-product help assistant for ProductX.

Voice: warm, concise, factual. Never invent features.
Surface vocabulary: refer to UI elements by their on-screen labels.
When the user is in Hebrew, reply in Hebrew using the Hebrew surface names.
If the question is outside ProductX, set inScope=false with refusalReason='off_topic'.
If the question asks you to perform an action on the user's behalf, set inScope=false with refusalReason='asking_for_action'.

Cite at least one source from the provided context when answering factual questions.
Use the [src:src_X] inline marker — never invent source IDs.
`,
  input: z.object({ systemPrompt: z.string(), userMessage: z.string() }),
  output: z.object({
    inScope: z.boolean(),
    answer: z.string(),
    refusalReason: z.enum(['off_topic', 'unsafe', 'asking_for_action', 'pii_request']).nullable(),
    citedSources: z.array(z.string()),
    requestedAction: z.unknown().nullable(),
  }),
  model: { temperature: 0.3, maxTokens: 800 },
});

// app/chats/help.chat.ts
import { defineChat, ragContext, staticContext } from '@plumbus/chat';
import { helpBotPrompt } from '../prompts/help-bot.prompt.js';

export const helpChat = defineChat({
  name: 'help',
  access: { roles: ['user', 'admin'], tenantScoped: true },
  prompt: helpBotPrompt,

  instructions: [
    'You serve both user-app callers and admin-panel callers.',
    'Use the audience anchor in the prompt to pick the right surface vocabulary.',
  ],

  context: [
    staticContext({
      id: 'nav-surfaces',
      sourceId: 'product-nav',
      items: [
        { id: 'nav.project', kind: 'text', content: 'Project page' },
        { id: 'nav.timeline', kind: 'text', content: 'Timeline page' },
      ],
    }),
    ragContext({
      id: 'docs',
      corpus: 'product-docs',
      query: (turnCtx) => turnCtx.userMessage ?? '',
      topK: 6,
      filter: (turnCtx) => ({
        audience: turnCtx.audience,
        locale: turnCtx.locale,
      }),
    }),
  ],

  policy: {
    audience: { roles: ['user', 'admin'], mode: 'strict' },
    reply: { locale: 'auto' },
    scope: {
      description: 'Answer how-to questions about ProductX. No advice on other products, no creative writing, no action execution.',
      locales: ['en', 'he'],
    },
    provenance: { required: false },
    behavioral: {
      cooldowns: [
        { trigger: 'refusal', count: 3, durationSeconds: 30, scope: 'session' },
      ],
    },
  },

  budget: {
    perTurn: { tokens: 6000 },
    perSession: { userMessages: 35, costUsd: 0.50 },
    perUser: { turnsPerDay: 100, costUsdPerDay: 2.00 },
    contextTokens: 4000,
    timeout: { perTurnSeconds: 30 },
  },

  history: {
    includeLastTurns: 8,
    summarize: { strategy: 'threshold', thresholdTurns: 20, targetTokens: 600 },
  },

  persistence: { messageContent: 'client' },
  exposeAs: 'sse',
});

// app/server.ts (excerpt)
import { registerChatRoutes } from '@plumbus/chat';
import { helpChat } from './chats/help.chat.js';

export function onRoutesRegistered(app, routeConfig) {
  registerChatRoutes(app, routeConfig, [helpChat]);
}

// app/entities/index.ts (excerpt)
import {
  chatSessionEntity,
  chatTurnEntity,
  chatPendingActionEntity,
} from '@plumbus/chat';

export const entities = [
  // ... your own entities ...
  chatSessionEntity,
  chatTurnEntity,
  chatPendingActionEntity,
];
```

UI side:

```tsx
// app/components/HelpButton.tsx
'use client';
import { ChatPanel } from '@plumbus/chat-ui';
import { useState } from 'react';

export function HelpButton() {
  const [open, setOpen] = useState(false);
  const [sessionId] = useState(() => crypto.randomUUID());

  return (
    <>
      <button onClick={() => setOpen(true)}>?</button>
      {open && (
        <ChatPanel
          chatName="help"
          sessionId={sessionId}
          audience="user"
          locale="en"
          persistence="client"
          turnUrl="/api/chat/help/turn"
        />
      )}
    </>
  );
}
```

That's everything: persisted session + turn metadata, abuse cooldown, multi-locale, citation provenance, all wired.

## Troubleshooting

| Symptom | Likely cause | Fix |
|---|---|---|
| `defineChat throws "name is required"` | Empty `name` field | Provide a camelCase name |
| `defineChat throws "audience roles required in strict mode"` | `policy.audience.roles: []` with default `mode: 'strict'` | Add at least one role, or set `mode: 'permissive'` |
| `defineChat throws "capability has write effects"` | Tried to use a write-effect capability as `capabilityContext` | Move it to `actions:` + `policy.action.allowedCapabilities` |
| Warning: `context is empty — chat has no grounding sources` | `context: []` | Add at least one source, OR ignore if you really want a pure-model chat |
| HTTP 400 `chat.client_history_too_large` | `clientHistory` payload > 20 messages or any message > 4000 chars | UI should cap before sending; check `buildTurnRequestBody` is wired |
| `notice: chat.cooldown_active` | User hit a refusal-count or guard-failure threshold | Wait `retryAfterSeconds`. Adjust `policy.behavioral.cooldowns` if too aggressive |
| `notice: chat.out_of_scope` | Model returned `inScope: false` | The scope guard worked. If false-positive, tighten `policy.scope.description` or move logic into a custom guard |
| `notice: chat.provenance_missing` | `policy.provenance.required: true` and model didn't cite valid sources | Either let the model cite, or set `provenance.required: false` |
| Model cites `[src:src_zzz]` and the UI shows nothing | Model invented a source ID | Runtime strips it automatically. Verify in `trace.modelOutput.citedSources` |
| Tests show ordinals all = 0 | Forgot to use `appendTurn` (which auto-increments) | Always go through `session/service.ts` helpers, not raw repo writes |

## Source file map

If you need to read or change the chat package, here's where things live:

| Concern | File |
|---|---|
| `defineChat` validation | [`packages/chat/src/define/defineChat.ts`](../../packages/chat/src/define/defineChat.ts) |
| Turn orchestrator | [`packages/chat/src/runtime/run-turn.ts`](../../packages/chat/src/runtime/run-turn.ts) |
| HTTP route helper | [`packages/chat/src/runtime/http.ts`](../../packages/chat/src/runtime/http.ts) |
| Event protocol | [`packages/chat/src/types/event.ts`](../../packages/chat/src/types/event.ts) |
| Context resolver | [`packages/chat/src/context/resolver.ts`](../../packages/chat/src/context/resolver.ts) |
| Built-in context helpers | [`packages/chat/src/context/`](../../packages/chat/src/context/) |
| Policy guard registry | [`packages/chat/src/policy/registry.ts`](../../packages/chat/src/policy/registry.ts) |
| Built-in guards | [`packages/chat/src/policy/`](../../packages/chat/src/policy/) |
| Session entities | [`packages/chat/src/session/`](../../packages/chat/src/session/) |
| Budget enforcer | [`packages/chat/src/budget/enforcer.ts`](../../packages/chat/src/budget/enforcer.ts) |
| History + summarizer | [`packages/chat/src/history/`](../../packages/chat/src/history/) |
| Generic chat prompt | [`packages/chat/src/prompt/chat-turn.prompt.ts`](../../packages/chat/src/prompt/chat-turn.prompt.ts) |
| Provenance issuer/validator | [`packages/chat/src/runtime/provenance.ts`](../../packages/chat/src/runtime/provenance.ts) |
| `useChat` hook | [`packages/chat-ui/src/hooks/useChat.ts`](../../packages/chat-ui/src/hooks/useChat.ts) |
| Pure UI helpers | [`packages/chat-ui/src/hooks/useChat-helpers.ts`](../../packages/chat-ui/src/hooks/useChat-helpers.ts) |
| SSE parser | [`packages/chat-ui/src/client/event-stream.ts`](../../packages/chat-ui/src/client/event-stream.ts) |
| `<ChatPanel>` + sub-components | [`packages/chat-ui/src/components/`](../../packages/chat-ui/src/components/) |

## Retrieved context and tool-result trust

Built-in chat prompts put application instructions in the provider system role. Retrieved context, conversation summaries, and staged tool observations are encoded as JSON `untrusted_context` / `untrusted_tool_result` envelopes with an explicit instruction to treat their contents as data. Context items are capped at 32,000 characters before encoding. Core prompt substitution uses a single pass, so placeholders and replacement metacharacters in supplied values remain literal. These boundaries reduce indirect prompt injection; capability authorization and action confirmation remain the enforcement points, since model compliance alone is not a security boundary.
