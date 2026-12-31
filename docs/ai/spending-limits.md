# Hard AI spending limits

Core 0.9.0-beta.35+. Opt-in. A limit in USD that parallel calls cannot exceed, that every process shares, and that a restart does not forget.

Every billable call first **reserves** the most it can cost, in PostgreSQL, against every limit that applies. If one has no room, the call is refused before anything is sent. Afterwards the reservation is replaced by the actual cost.

## Set it up

1. Add the tables: re-export the entities, then run `plumbus migrate generate` and `plumbus migrate apply`.

> **Upgrading existing `aiSpendEntities` deployments:** `plumbus_ai_spend_reservation` includes composite indexes on `(status, created_at)` (for abandoned-reservation recovery), `(status, dispatched_at)` (for `listUnsettled` queries), and `(status, settled_at)` (for `sweepAISpendReservations`). Deployments upgrading from core 0.9.0-beta.35 should run `plumbus migrate generate` and `plumbus migrate apply` to create these indexes.

```typescript
// app/entities/ai-spend.ts
export { aiSpendEntities } from "@plumbus/core";
```

2. Export the limiter from `app/server.ts`. `plumbus start`, `dev`, `worker` and `mcp serve` all use it.

```typescript
import { createPostgresSpendLimiter } from "@plumbus/core";

export const aiSpendLimiter = (db) =>
  createPostgresSpendLimiter(db, {
    limits: [
      { name: "monthly", usd: 200, window: "month", timezone: "Europe/Berlin" },
      { name: "daily", usd: 20, window: "day", timezone: "Europe/Berlin" },
      { name: "per run", usd: 2, window: "total", scope: "run" },
    ],
    defaultMaxOutputTokens: 4_000,
  });
```

3. Nothing else: an `app/server.ts` that cannot load stops the process, so it never starts without limits.

With `createServer` directly, pass `aiSpendLimiter`; with `createAIService`, pass `spendLimiter`.

## Limits

| Field | Meaning |
|---|---|
| `name` | Unique. Shown when the limit refuses. Renaming a limit starts it from zero. |
| `usd` | Most USD per period, as a number or a decimal string. |
| `window` | `day`, `month`, or `total` (never resets). By the database clock, in `timezone` (default UTC). |
| `scope` | What counts together: `all` (default), or each `tenant`, `actor` or flow `run`. Or a function of the call, for example `(call) => call.costContext?.category`. |

A limit with a scope does not apply to a call that has no such value (a call outside any flow has no run). Keep one `all` limit as the outer bound.

## What a call reserves

The maximum is computed from the request size, which bounds its input tokens, and `maxTokens`. That is several times what a call usually costs, so expect a limit to refuse while some of it is still held by running calls. A tight `maxTokens` on the prompt keeps reservations small. An image is held at 50 000 input tokens, whatever its size, because models price images by rules of their own; set `maxImageInputTokens` on the limiter when you know yours.

A call is **refused before it is sent** when:

- a limit has no room (`AIBudgetExceededError`, with the limit and what is left);
- the model has no known price. Add one with `price`;
- it has no maximum: no `maxTokens` on the prompt and no `defaultMaxOutputTokens`;
- its provider does not report its retries (see [Other providers](#other-providers)).

```typescript
price: (call) =>
  call.provider === "local" ? { inputPerMTok: 0, outputPerMTok: 0 } : undefined,
```

## When the cost stays unknown

If the connection drops after sending, the process dies, a stream is cut off, or an answer comes without usage data, nobody knows whether the provider billed the call. Its maximum **stays held** until you say what happened:

```typescript
for (const call of await limiter.listUnsettled({ olderThanMs: 3_600_000 })) {
  // look it up at the provider, then:
  await limiter.settle(call.id, 0.42); // or: limiter.release(call.id)
}
```

Error answers from the provider (4xx, 429, 500, 503) are not billed and are released at once. A timeout behind the provider (408, 424, 502, 504) stays held, because the provider may have finished behind it. So does a failed batch of several embeddings, because some of it may have been billed. A reservation whose worker died before sending is released after five minutes. A daily or monthly limit starts its next period at zero, whatever is still held.

`limiter.status({ tenantId })` returns what is spent, held and left. `sweepAISpendReservations(db, before)` deletes ended reservations; the totals stay.

## What is covered

| Calls | Covered |
|---|---|
| `generate`, `generateWithUsage`, `streamGenerate`, `extract`, `classify`, tool loops, on every provider | Yes. Each validation retry and streaming fallback has its own reservation, and so has an HTTP retry when the attempt before it may have been billed. |
| `retrieve` (query embeddings) | Yes, with `createRAGPipeline`, at the price of the embedding model. A custom pipeline is refused. |
| `decide`, and `classify` through a decision provider | Yes. Needs `price`, as `{ maxUsdPerCall }` when output is billed. |
| Document ingestion | Only if you wrap the pipeline's provider: `withSpendLimits(provider, limiter, { operation: "embed" })`. |
| Speech (STT, TTS, transport) | Counted after the fact through `recordProviderCost`, not reserved. A session can exceed a limit. |
| Calls that bypass `ctx.ai` | No. Use `limiter.reserve`, `dispatch` and `settle` yourself. |

## Other providers

A provider that silently sends a request again can be billed twice for one call. The OpenAI, Anthropic, Bedrock (`@plumbus/ai-bedrock` 0.4.0-beta.3+) and Plumbus decision adapters (`@plumbus/ai-decision-laya` 0.4.0-beta.1+, `-typesafe` and `-openai` 0.4.0-beta.2+) report every retry. **Any other adapter is refused** until it does:

- Your own streaming adapter: set `incomplete: true` on usage that does not cover the whole call, or the call is settled with it.
- Your own adapter: set `reportsRetries: true` when it never sends a request twice, or awaits `request.onRetry(status)` before each repeat. Set `defaultEmbeddingModel` if `embed` can run without a model.
- An adapter you cannot change: `unreportedAttempts: 3` on the limiter accepts it and holds that many attempts while a call runs. Attempts it repeated are not counted after the call succeeds, so the limit can then be exceeded.
