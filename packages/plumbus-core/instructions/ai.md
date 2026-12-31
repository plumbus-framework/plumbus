# AI Runtime

Plumbus provides structured AI interactions through prompts and the `ctx.ai` service.

## Defining a Prompt

```ts
import { definePrompt } from "@plumbus/core";
import { z } from "@plumbus/core/zod";

export const summarizeTicket = definePrompt({
  name: "summarizeTicket",
  domain: "support",

  input: z.object({ ticketText: z.string(), customerTier: z.string() }),
  output: z.object({
    summary: z.string(),
    priority: z.enum(["low", "medium", "high"]),
    sentiment: z.enum(["positive", "neutral", "negative"]),
  }),

  // provider and model are resolved from config/env at runtime — only set tuning params here
  model: {
    temperature: 0.3,
    maxTokens: 500,
  },
});
```

Prompts should NOT hardcode `provider` or model `name` unless you have a deliberate per-prompt override. Prefer env-based resolution (`AI_DEFAULT_*`, `PROMPT_{NAME}_*`) or `resolveAiOverrides` in `app/server.ts`. Only set `temperature`, `maxTokens`, and provider-neutral `reasoning` when tuning is part of the contract. Bare `z.string()` outputs run in plain text mode. See `prompts.md` for `system`/`description` content and the full `ModelConfig` table.

## `ctx.ai` Operations

### Generate

Invoke a named prompt with typed input, get validated output:

```ts
const result = await ctx.ai.generate({
  prompt: "summarizeTicket",
  input: { ticketText: input.text, customerTier: "enterprise" },
});
// result is typed: { summary: string, priority: "low"|"medium"|"high", sentiment: ... }
```

### Extract

Extract structured data from text using a Zod schema:

```ts
const invoice = await ctx.ai.extract({
  schema: z.object({ invoiceNumber: z.string(), total: z.number(), dueDate: z.string() }),
  text: input.emailBody,
});
```

### Classify

**Start with [the classification recipe](ai-classification.md)** for provider/model
selection, TypeSafe/Jev, Laya, and OpenAI Decisions registration, defaults, thresholds,
and cost hooks (core **0.7.4+**). Use `classify()` for matching labels and `decide()`
for richer typed questions. Keep calls inside capabilities/flows.

Classify text into provided categories:

```ts
const labels = await ctx.ai.classify({
  labels: ["billing", "technical", "general", "urgent"],
  text: input.ticketText,
});
```

### Retrieve (RAG)

Retrieve relevant documents from the vector store:

```ts
const docs = await ctx.ai.retrieve({ query: "refund policy for enterprise customers" });
// docs: Array<{ content: string, source: string, score: number, metadata?: Record<string, unknown> }>
```

Ingest documents with `plumbus rag ingest <path>` (see `cli.md`).

### Generate With Usage

Returns validated output plus token counts and per-request cost:

```ts
const { data, usage, model, provider, cost } = await ctx.ai.generateWithUsage({
  prompt: "summarizeTicket",
  input: { ticketText: input.text, customerTier: "enterprise" },
});
```

`generateWithUsage` is **overloaded**: called without `tools` (as above) it returns the flat `AIFinalGenerateResult` — `.data` is always present, plus a `finishReason`. Called **with** `tools` it returns the discriminated `AIToolEnabledGenerateResult` (see [Tool calling](#tool-calling-provider-native)).

`generateWithUsage` also accepts per-call `provider`, `model`, and provider-neutral `reasoning` overrides:

```ts
await ctx.ai.generateWithUsage({
  prompt: 'assistant.turn',
  input: {},
  provider: 'anthropic',
  model: 'claude-sonnet-5',
  reasoning: { mode: 'effort', effort: 'medium' },
});
```

Omit `reasoning` to inherit prompt/config; use `null` to restore the provider/model default for one call, clearing both inherited `reasoning` and inherited legacy `reasoningEffort`. Explicit modes are `{ mode:'disabled' }`, `{ mode:'effort', effort:'minimal'|'low'|'medium'|'high'|'xhigh'|'max' }`, and `{ mode:'budget', maxTokens }`. Built-in core adapters translate the intent: OpenAI uses Chat Completions normally and switches caller-tool requests that need active/default GPT-5.6 or GPT-6 reasoning to the Responses API; Anthropic uses `thinking` + `output_config.effort`. GPT-6 Chat Completions use `max_completion_tokens`; GPT-6 requests omit sampling temperature unless reasoning is explicitly disabled. From `gpt-6.2-*`, Responses requests carry the system prompt as the first `developer` input item (those models put top-level `instructions` after the input). Responses tool continuations are stateless (`store:false`) and preserve encrypted reasoning items through server-owned `providerState`. Custom providers translate the contract in their own `AIProviderAdapter`. Unsupported modes fail with `AIInvalidRequestError` before provider I/O when the adapter can identify the incompatibility. No GPT-6 model accepts effort `minimal`, and `gpt-6.2-astra` / `gpt-6.2-sol` / `gpt-6-astra` / `gpt-6.1-sol` have no off switch (`{ mode:'disabled' }` fails; use `low`). `gpt-6.1-terra`, `gpt-6-sol` and `gpt-6-luna` accept `{ mode:'disabled' }` (`none`); Terra is priced in the cost table from core 0.8.3. Claude Fable 5.1/5, Mythos 5.1/5/Preview, Opus 5.5/5/4.8/4.7, Sonnet 5.5/5, and Haiku 5.5 reject any `temperature` other than 1, so Plumbus omits its `0.7` default for them and fails other explicit values locally. On those models disabled is sent as `thinking: { type: 'between_tools' }` on `claude-sonnet-5-5` and fails on Opus 5.5, Fable, and Mythos (thinking cannot be turned off; lower the effort), and budgets fail on all but `claude-mythos-preview`. Deprecated `reasoningEffort` remains the unchanged OpenAI-only `'low' | 'medium' | 'high'` shorthand.

### Prompt caching (Anthropic / Bedrock)

Core **0.7.9+**. Pass `cache: true` (system + tools) or `{ system?, tools?, messages? }` on `generate` / `generateWithUsage` / `streamGenerate` / `runToolLoop`. To make it the default for every call, set `AI_PROMPT_CACHE=true` (or sections such as `system,messages`); a per-call `cache` overrides it. Anthropic gets `cache_control`; Bedrock Claude gets Converse `cachePoint` (`@plumbus/ai-bedrock` 0.2.2+), except Claude 3 Haiku / Sonnet / Opus and Claude 3.5 Sonnet `20240620`, which reject it, and Claude 3.5 Sonnet v2 (Preview-only on Bedrock). OpenAI and non-Claude Bedrock models ignore the option. Shorter prompts may not meet provider minima — the call still succeeds.

`cache: true` marks only the system prompt and tools. In a single-turn call, a prompt's `description` and its input go into the user message, so keep long, stable instructions in `system`. In multi-turn mode (`messages` set), the description and `Input: {...}` are merged into the system prompt, so an input that changes between turns writes a new cache entry every turn.

```ts
await ctx.ai.generateWithUsage({
  prompt: 'classifyTicket',
  input: { ticketText },
  cache: true,
});
```

### Tool calling (provider-native)

Pass `tools` to `generate` / `generateWithUsage` to let the model call functions natively. Both built-in adapters implement caller tools on the wire (OpenAI `tools`/`tool_calls`; Anthropic `tool_use`/`tool_result` + `input_schema`). Build each `AITool.parameters` from `zodToProviderJsonSchema(schema).schema`:

```ts
import type { AITool } from "@plumbus/core";

const tools: AITool[] = [
  {
    name: "lookupOrder",
    description: "Look up an order by id",
    parameters: zodToProviderJsonSchema(lookupOrderInput).schema,
  },
];

const result = await ctx.ai.generateWithUsage({
  prompt: "assistant.turn",
  input: { userMessage },
  tools,
  toolChoice: "auto",                 // 'auto' | 'none' | { type: 'function', function: { name } }
  toolExecution: { parallelToolCalls: false },
  outputValidation: "none",            // disable output-schema validation during tool rounds
});

if (result.finishReason === "tool_calls") {
  for (const call of result.toolCalls) {
    // call.argumentsStatus is 'parsed' | 'invalid' — only execute 'parsed' calls.
    // The tool-calls branch has NO `.data`.
  }
} else {
  result.data; // final structured answer (flat AIFinalGenerateResult)
}
```

**Result typing.** A no-tools call returns `AIFinalGenerateResult<T>` (`.data` unconditional — back-compatible). A tools-enabled call returns `AIToolEnabledGenerateResult<T>`, a union keyed on `finishReason`: `'tool_calls'` carries `toolCalls` and no `.data`; any other reason carries `.data` and no `toolCalls`. Narrow on `finishReason` before touching `.data`.

**Bounded loop — `runToolLoop`.** For a full request→tool→observe→request loop, use `runToolLoop` (imported from `@plumbus/core`) instead of hand-rolling one:

```ts
import { runToolLoop } from "@plumbus/core";

const { final, messages, rounds } = await runToolLoop(ctx.ai, {
  prompt: "assistant.turn",           // a registered prompt NAME
  input: { userMessage },
  tools,
  execute: async (call) => {          // only receives 'parsed' calls
    return runMyTool(call.name, call.arguments);
  },
});
// final is a flat AIFinalGenerateResult; final.data is the answer.
```

`runToolLoop` defaults to `maxRounds: 8` (hard cap 20). On round exhaustion it makes ONE final request that **omits both `tools` and `toolChoice`** (never `toolChoice: 'none'`), so it always resolves to a non-tool answer. Invalid-argument tool calls are **never** executed — they surface to the model as a bounded `tool_arguments_invalid` observation. Observations are byte-bounded and wrapped in an `untrusted_tool_result` envelope. Pass `cache: true` to reuse the cached system prompt and tools across rounds (core 0.7.9+); it is forwarded to every request.

An external `AIProviderAdapter` that omits the optional `capabilities` field is treated as declaring every capability `false` (no tool support).

> `@plumbus/chat`'s tool calling (`policy.toolCalling`, Path B) runs its **own** bounded loop with a different default (`maxToolRounds: 5`) — it does **not** call `runToolLoop`. Use `runToolLoop` for capability/flow authors and standalone `ctx.ai` tool loops, not to reimplement chat.

### Stream Generate

Stream partial output for long-running generations:

```ts
for await (const event of ctx.ai.streamGenerate({
  prompt: "writeChapter",
  input: { topic: input.topic },
})) {
  if (event.type === "delta") process.stdout.write(event.text);
}
```

### Multi-turn messages

Pass explicit chat messages instead of a named prompt:

```ts
await ctx.ai.generate({
  messages: [
    { role: "system", content: "You are a helpful assistant." },
    { role: "user", content: input.question },
  ],
});
```

### Cost helpers

- `ctx.ai.checkProviderCostBudget()` — pre-flight budget check before provider calls
- `ctx.ai.recordProviderCost()` — record spend from external provider usage APIs

## Output Validation

All AI responses are validated against the prompt's output Zod schema. On failure, the framework retries generation (configurable). If retries are exhausted, a structured error is raised.

## Cost Tracking

Every AI invocation records: model used, input/output token counts, latency, and prompt name. Token counts come directly from provider responses.

**Per-request accounting** uses `estimateModelCost()` and the fixed pricing catalog. The legacy `calculateModelCost()` and generation `cost` remain numeric for compatibility, but an unknown model produces `costAvailable: false`; it must be recorded as `null` in a custom ledger. Use `aggregatedCostAvailable` for tool-loop totals and `costAvailable` for embedding callbacks. Explicit free costs remain zero/available. Cached-token and long-context adjustments use provider usage metadata. Sol's bundled window uses $4/$20 ($0.40 cached input) before `2026-11-29`, then $5/$30 ($0.50 cached input). This is a static accounting fallback after the minimum guaranteed promotional period, not a confirmed provider expiry. Do not add runtime pricing fetches.

**Provider-supplied cost:** when an adapter sets `cost` on `ProviderResponse` / stream `done` (Amazon Bedrock via `@plumbus/ai-bedrock`), `createAIService` **prefers that value** over `MODEL_PRICING`. Bedrock never returns USD — the add-on multiplies usage × AWS Price List rates (auto-download or `AI_BEDROCK_PRICING_FILE`). Do not alias Bedrock rates to Anthropic catalog rows.

`generateWithUsage()` and `streamGenerate()` expose `cost` on each call. Budget limits (`BudgetConfig`) can gate requests by tokens or dollar amounts.

**Optional billing reconciliation:** use `createUsageAPIClient()` + `createCostTracker().syncCosts()` to pull actual invoices from provider billing APIs — this supplements, but does not replace, per-request cost from the pricing table:

```ts
import { createUsageAPIClient, createCostTracker } from "@plumbus/core";

const openaiUsage = createUsageAPIClient({
  provider: "openai",
  apiKey: process.env.AI_OPENAI_API_KEY,
});

const costTracker = createCostTracker(budgetConfig, [openaiUsage]);
const result = await costTracker.syncCosts();
```

## Configuration via Environment Variables

Use `loadConfig()` from `@plumbus/core` in your `config/app.config.ts` — it reads AI provider settings from env vars automatically.

### Single Provider

```bash
AI_PROVIDER=openai
AI_API_KEY=sk-...
AI_BASE_URL=https://custom-endpoint.com/v1   # optional, omit for default
AI_MODEL=gpt-4o-mini
```

### Multi-Provider

Set `AI_DEFAULT_PROVIDER` to enable multi-provider mode. Env-based discovery supports **`AI_OPENAI_*`**, **`AI_ANTHROPIC_*`**, and **`AI_BEDROCK_*`** (region-based; no API key). Other `AI_{NAME}_API_KEY` values are ignored with a warning. Wire additional providers programmatically through `createAIService` and a custom `AIProviderAdapter`.

A present-but-empty API-key slot is treated as unset — the slot is skipped so a leftover blank dotenv line does not crash worker boot. If that provider is the default, set a real key. Do not invent a placeholder key to “satisfy” validation.

```bash
AI_DEFAULT_PROVIDER=openai

AI_OPENAI_API_KEY=sk-...
AI_OPENAI_BASE_URL=https://custom-openai.com/v1   # optional
AI_OPENAI_MODEL=gpt-4o-mini

AI_ANTHROPIC_API_KEY=sk-ant-...
AI_ANTHROPIC_BASE_URL=https://custom-anthropic.com  # optional
AI_ANTHROPIC_MODEL=claude-sonnet-4-20250514
```

### Amazon Bedrock

Requires `@plumbus/core` **≥ 0.7.0** (prompt caching needs core **≥ 0.7.9** and `@plumbus/ai-bedrock` **≥ 0.2.2**).

```bash
pnpm add @plumbus/ai-bedrock
```

```bash
AI_DEFAULT_PROVIDER=bedrock
AI_BEDROCK_REGION=us-east-1
AI_BEDROCK_MODEL=anthropic.claude-sonnet-4-5-20250929-v1:0
# containers (recommended) — mount normalized rates; no Price List CDN egress:
# AI_BEDROCK_PRICING_FILE=/config/bedrock-pricing.json
```

Auth is IAM / IRSA / default credential chain (SDK may honor `AWS_BEARER_TOKEN_BEDROCK`). Price List URLs, curl, normalize script, ConfigMap:

- `node_modules/@plumbus/ai-bedrock/instructions/framework.md`
- `node_modules/@plumbus/ai-bedrock/instructions/pricing.md`

Example rates URL (public, no IAM):

```text
https://pricing.us-east-1.amazonaws.com/offers/v1.0/aws/AmazonBedrockFoundationModels/current/us-east-1/index.json
```

Each prompt's `model.provider` routes to the named provider; prompts without a provider field use `defaultProvider`.

### Default Model

Set a global fallback model that all prompts use unless overridden:

```bash
AI_DEFAULT_MODEL=gpt-4o
```

### Default Prompt Caching

Turn on Anthropic / Bedrock prompt caching for every call (see [Prompt caching](#prompt-caching-anthropic--bedrock)):

```bash
AI_PROMPT_CACHE=true            # system + tools; or e.g. system,tools,messages
```

### Per-Prompt Overrides

Override model, provider, temperature, or maxTokens for any specific prompt via env vars:

```bash
# Format: PROMPT_{NAME}_{FIELD}
# Name = prompt name with dots → underscores, UPPERCASED
# Fields: PROVIDER, MODEL, TEMPERATURE, MAX_TOKENS

# Route "writer.write_chapter" to Anthropic:
PROMPT_WRITER_WRITE_CHAPTER_PROVIDER=anthropic
PROMPT_WRITER_WRITE_CHAPTER_MODEL=claude-sonnet-4-20250514

# Use a cheaper model for metadata extraction:
PROMPT_INTERVIEW_EXTRACT_METADATA_MODEL=gpt-4o-mini
```

### Model Resolution Chain

When a prompt is invoked, the model is resolved in this order:

1. **Dynamic overrides** (`resolveAiOverrides` hook) — highest priority
2. **Per-prompt env override** (`PROMPT_{NAME}_MODEL`)
3. **Prompt definition** (`model.name` in `definePrompt`) — if set
4. **Default model** (`AI_DEFAULT_MODEL`) — global fallback

Provider resolution follows the same chain: dynamic override → per-prompt env → prompt definition → `AI_DEFAULT_PROVIDER`.

## Dynamic AI Config (DB Overrides)

For runtime model configuration (e.g. admin dashboard changing models without restart), export a `resolveAiOverrides` function from `app/server.ts`:

```ts
import type { ServerConfig } from '@plumbus/core';
import { sql } from 'drizzle-orm';

export const resolveAiOverrides: NonNullable<ServerConfig['resolveAiOverrides']> = async (db) => {
  const rows = await db.execute(sql`SELECT config_key, config_value FROM ai_config`);
  // Parse rows into override format and return
  return {
    defaultModel: 'gpt-4o',        // override global default
    defaultProvider: 'openai',      // override global provider
    promptOverrides: {              // per-prompt overrides (key = lowercase, dots → underscores)
      interview_ask_next_question: { model: 'gpt-4o', temperature: 0.7 },
    },
  };
};
```

The framework calls this hook before each `generate()`, `generateWithUsage()`, and `streamGenerate()` call (`extract()` and `classify()` do not call it, but use the overrides an earlier generation in the same `ctx` applied). Dynamic overrides merge with and take priority over env-based config.

**Caching**: Set `aiOverridesCacheTtlMs` on `ServerConfig` / runtime startup options (e.g. `60_000` for a 60-second TTL; default `0`: every generation runs the hook itself) so the framework caches resolved overrides without querying the database on every AI call. API credentials (API keys) always come from environment variables — only model selection, temperature, and maxTokens should be stored in the database.

## Security

Classified-field scanning is **opt-in**. It runs only when `aiProviders.security` is set in config or via `AI_SECURITY_*` env vars. Omit the block entirely to leave AI calls unscanned (capability `access` policies still apply).

When configured:

| Mode | Behavior |
|------|----------|
| `redact` (default) | Warn at `warnThreshold`; replace fields at/above `redactThreshold` with `[REDACTED]` and continue |
| `block` | Abort the AI call when any field at/above `warnThreshold` is detected (`AISecurityBlockedError`) |

Entity definitions are merged from the registry when the `security` block is present. Thresholds: `warnThreshold` / `redactThreshold` on config, or `AI_SECURITY_WARN_THRESHOLD` / `AI_SECURITY_REDACT_THRESHOLD`. Invalid `AI_SECURITY_MODE` values warn at load and fall back to `redact`.

Also:

- Tenant isolation is enforced — prompts cannot access cross-tenant data
- Cost and explainability hooks depend on configured services; do not assume audit durability or complete pricing without checking that wiring.

See `docs/ai/ai-integration.md` and `docs/upgrading-contract-alignment.md` §12.


## Security release rules (core 0.7.0)

- `ctx.ai` is bound to the executing actor/tenant. Keep `withContext` on wrappers; never reuse another caller's bound service. Missing-tenant retrieval returns only unscoped documents.
- With security configured, generate/stream/extract/classify apply the field-classification policy. Extract/classify use the `text` field; arbitrary free-text PII is not automatically detected. Explainability stores redacted input.
- Unknown prior spend rejects further requests when a dollar cap is configured. Local/unpriced providers still work without dollar caps; explicit free prices stay supported. Never supply fake zero costs to bypass budgets.
- Read [the security release checklist](./upgrading-security-release.md) before upgrading custom cost hooks or AI wrappers.


## Typed decisions (core 0.7.3+)

For choices, scores, and probabilities, use `ctx.ai.decide()` inside capabilities
and flows. Define reusable contracts with `defineDecision` from
`@plumbus/ai-decision`; CLI startup discovers `app/decisions/`. The shared contract
package is provided by core; install only the TypeSafe, Laya, or OpenAI Decisions
provider required by the app. Export `decisions = { providers, defaultProvider }` from
`app/server.ts` for both API and workers, using `createTypeSafeDecisionAdapter`,
`createLayaDecisionAdapter`, or `createOpenAIDecisionAdapter` at that server-owned
boundary. Do not register these adapters as text-completion providers or call them
directly for app business logic.

Core records `operation: 'decide'` with actual model, usage, cost, tenant/actor,
optional `decisionName`, and the caller's `costContext`. Existing
`onAICostRecorded(record, costContext, db)` hooks persist these rows; include the
new operation in any app-owned ledger enum/schema. Failed responses and cancelled
calls also produce rows. Unknown USD cost is null, never a free zero. Security
scans state and structured questions; budgets are checked before provider work.
Use `mockAI({ decide: result })` and test through `runCapability`/`simulateFlow`.

Guide: https://github.com/plumbus-framework/plumbus/blob/main/docs/ai/decision-providers.md
