# AI Integration Guide

Core **0.7.3+** also provides `ctx.ai.decide()` for typed decision providers
(`@plumbus/ai-decision-typesafe`, `@plumbus/ai-decision-laya`, and, with core 0.7.9+,
`@plumbus/ai-decision-openai`). It records `operation: 'decide'` through the existing cost tracker and
`onAICostRecorded` hook, including billed validation failures and cancellations.
See [decision registration, named contracts, and accounting](./decision-providers.md#application-integration-and-cost-recording).


Plumbus provides a structured AI runtime with typed prompts, output validation, cost tracking, RAG, and security controls.

## Overview

```
┌─────────────────────────────────────────────────────────┐
│                    AI Runtime                            │
│                                                         │
│  ┌──────────┐  ┌──────────────┐  ┌──────────────────┐  │
│  │ Prompts  │  │ Providers    │  │ RAG Pipeline     │  │
│  │          │  │              │  │                  │  │
│  │ define   │  │ OpenAI*      │  │ Ingest → Chunk   │  │
│  │ Prompt() │  │ Anthropic*   │  │ → Embed → Store  │  │
│  │          │  │ Bedrock†     │  │ → Retrieve       │  │
│  └────┬─────┘  └──────┬───────┘  └────────┬─────────┘  │
│       │               │                   │             │
│  ┌────▼───────────────▼───────────────────▼──────────┐  │
│  │              ctx.ai Service                           │  │
│  │  recordProviderCost() | generate() | generateWithUsage()  │  │
│  │  streamGenerate() | extract() | classify() | retrieve()   │  │
│  └───────────────────────────────────────────────────┘  │
│                                                         │
│  ┌─────────────┐  ┌────────────┐  ┌─────────────────┐  │
│  │ Security    │  │ Cost       │  │ Explainability  │  │
│  │ PII check   │  │ Budget     │  │ Audit trail     │  │
│  │ Scope check │  │ Tracking   │  │ Decision record │  │
│  └─────────────┘  └────────────┘  └─────────────────┘  │
└─────────────────────────────────────────────────────────┘

* Built into @plumbus/core (fetch-based OpenAI/Anthropic adapters).
† Optional package @plumbus/ai-bedrock (AWS SDK) — install explicitly.
```

## Defining Prompts

```typescript
import { definePrompt } from "@plumbus/core";
import { z } from "zod";

export const classifyTicket = definePrompt({
  name: "classifyTicket",
  system: "You classify support tickets. Return only the requested fields.",
  description: "Classify a support ticket by department and urgency",
  domain: "support",
  input: z.object({
    ticketText: z.string(),
    customerTier: z.enum(["free", "pro", "enterprise"]).optional(),
  }),
  output: z.object({
    department: z.enum(["billing", "technical", "general", "security"]),
    urgency: z.enum(["low", "medium", "high", "critical"]),
    confidence: z.number().min(0).max(1),
  }),
  model: {
    provider: "openai",
    name: "gpt-4o-mini",
    temperature: 0.2,
    maxTokens: 256,
    // reasoning: { mode: "effort", effort: "medium" },
  },
});
```

`system` is optional. Use it for stable provider-level instructions such as role,
safety, output policy, or language policy. `description` remains the user/data
message. Both fields support simple top-level `{{key}}` substitution from the
prompt input, and prompts without `system` keep the old single-message behavior.
If a prompt renders a complete user message into one placeholder, set
`appendUnsubstitutedInput: false` to prevent remaining input keys from being
appended as `Input: {...}`.

## Using AI in Capabilities

### Generate (Structured Output)

```typescript
defineCapability({
  name: "analyzeTicket",
  kind: "action",
  domain: "support",
  effects: { data: ["Ticket"], events: ["ticket.classified"], external: [], ai: true },
  handler: async (ctx, input) => {
    const result = await ctx.ai.generate({
      prompt: "classifyTicket",
      input: { ticketText: input.body, customerTier: input.tier },
    });
    // result is { department, urgency, confidence }

    await ctx.data.Ticket.update(input.ticketId, {
      department: result.department,
      urgency: result.urgency,
    });

    return result;
  },
});
```

### Generate With Usage (Token Tracking)

When you need actual token counts (e.g., for accurate cost recording):

```typescript
const { data, usage, model, provider, cost } = await ctx.ai.generateWithUsage({
  prompt: "classifyTicket",
  input: { ticketText: input.body },
});
// data = { department, urgency, confidence }
// usage = { inputTokens: 498, outputTokens: 48, totalTokens: 546,
//           cachedInputTokens: 200, cacheWriteTokens: 0 }
// model = "gpt-4o-mini"
// provider = "openai"
// cost = 0.000045
```

`generate()` returns only the data; `generateWithUsage()` returns `{ data, usage, model, provider, cost }`.

For a one-off override, `generateWithUsage` accepts `provider`, `model`, and provider-neutral `reasoning`. Leaving a field undefined preserves normal prompt/config resolution; `reasoning:null` restores the provider/model default for that call and clears both inherited `reasoning` and inherited legacy `reasoningEffort`. Use `{ mode:'disabled' }`, `{ mode:'effort', effort }`, or `{ mode:'budget', maxTokens }`. The selected adapter translates the intent into its native wire format and explicitly rejects modes it cannot represent. Legacy `reasoningEffort` remains exactly `'low' | 'medium' | 'high'` with its previous OpenAI-only behavior.

### Prompt caching (Anthropic / Bedrock)

Core **0.7.9+** (Bedrock also needs `@plumbus/ai-bedrock` **0.2.2+**). The Anthropic API only caches prompts the client marks with `cache_control`; Claude on Bedrock caches implicitly on a best-effort basis, and `cachePoint` marks make it explicit. Pass `cache` on `generate`, `generateWithUsage`, `streamGenerate`, or `runToolLoop` (which forwards it to every round):

```typescript
await ctx.ai.generateWithUsage({
  prompt: "classifyTicket",
  input: { ticketText },
  cache: true, // or { system: true, tools: true, messages: false }
});
```

To turn caching on for every call, set `AI_PROMPT_CACHE=true` (or a list of sections such as `system,messages`). `loadConfig()` stores it as `aiProviders.cache` (and `ai.cache` in single-provider mode), and the API server and workers pass it to `createAIService({ cache })`. Apps that build the service themselves pass `cache` there. A per-call `cache` overrides the default.

| Value | Effect |
| --- | --- |
| `true` | Cache system + tools (not messages) |
| `{ system?, tools?, messages? }` | Per-section control; omitted fields are `false` |
| `false` | No marks, even when the default is on |

`cache: true` marks only the system prompt and tools. In a single-turn call, a prompt's `description` and its input go into the user message, so a prompt that keeps most of its text there gains little. In multi-turn mode (`messages` set), the description and `Input: {...}` are merged into the system prompt, so an input that changes between turns writes a new cache entry every turn. The same applies to input values substituted into `system` through `{{key}}`.

When enabled, adapters add provider marks:

| Surface | Anthropic | Bedrock (Converse) |
| --- | --- | --- |
| System | `[{ type:'text', text, cache_control:{ type:'ephemeral' } }]` | `{ cachePoint:{ type:'default' } }` after the system text |
| Tools | `cache_control` on the last tool | `cachePoint` at the end of `toolConfig.tools` |
| Messages | `cache_control` on the last message content block | `cachePoint` at the end of the last message |

OpenAI ignores `cache` (automatic prompt caching). Bedrock emits `cachePoint` only for Claude model ids (`anthropic.claude…`, with or without an inference-profile prefix such as `us.`, `jp.` or `global.`; a model ARN gets none). It skips Claude 3 Haiku, Claude 3 Sonnet, Claude 3 Opus, and Claude 3.5 Sonnet `20240620`, which reject `cachePoint`, Claude 3.5 Sonnet v2 (`20241022`, explicit caching in Preview), and every non-Claude family (Nova caches on its own), so those requests still succeed. Providers also enforce a minimum prefix length; shorter prompts succeed without a cache write. Cache reads and writes come back as `usage.cachedInputTokens` / `usage.cacheWriteTokens` and are priced as before.

For structured-output prompts, you can override validation retries per request when you need faster failure or different retry behavior for one call site:

```typescript
await ctx.ai.generateWithUsage({
  prompt: "timeline.propose_periods",
  input: { events, language: "en" },
  validation: { maxRetries: 0, feedbackOnError: false },
});
```

When structured-output validation still fails, Plumbus throws an `AIValidationError`. The error carries `attempts`, `rawOutput` (final raw model completion), `validationMessage`, and — new in 0.3.0 — `usage`, `model`, and `provider` so failure-path cost recording knows what the provider actually billed across the retry loop. In core 0.7.9+ it also carries `cost`: each attempt priced on its own usage (adapter cost, else the catalog), omitted when an attempt cannot be priced. Catch it in capability handlers to surface a structured error to the caller instead of a generic 500.

### streamGenerate (streaming completions)

`ctx.ai.streamGenerate({ prompt, input, ... })` yields `AIStreamEvent` values (`delta` with partial text, then `done` with validated `data` and usage, or `error`). Token accounting and optional `onAICostRecorded` behave like non-streaming calls. Streaming uses the same prompt registry, substitution, validation, and structured-output paths as `generate()`, and frames incoming SSE lines incrementally across decoded chunks to avoid quadratic buffer reallocation on fragmented or large streams.

A custom `AIProviderAdapter.stream()` must yield `{ type: 'done' }` when the provider confirms completion, even for plain text. A finish reason is optional. The service also collects usage sent after `done`. A generator's return value and a `done: true` property on a text chunk do not signal completion.

If the adapter finishes iterating without a `done` or `error` event, `streamGenerate()` throws `AIIncompleteOutputError` with the partial text and records an incomplete call. Report provider failures by throwing or yielding an `error` event. For example, an OpenAI or Anthropic error inside an HTTP 200 stream yields an `error` event and records a failed call. Neither a missing completion event nor a provider error triggers a validation retry.

### Native multi-turn (`messages`)

Optional **`messages`**: `Array<{ role: 'user' | 'assistant'; content: string }>`.

When **`messages` is non-empty**, the OpenAI and Anthropic adapters send `[system?, ...messages]` to the provider. The **`prompt` field on the wire is not used as an extra user message** in that mode. The AI service merges the rendered description (`system` + `description` from `buildPromptText`) into the provider **`system`** block so template-backed context is not dropped.

Use this for real chat transcripts instead of concatenating history into one giant `input` blob. The **last** entry should normally be **`user`** when the model is answering the latest user turn.

Supported on **`generate`**, **`generateWithUsage`**, and **`streamGenerate`**. Omit `messages` for existing single-turn prompts.

```typescript
import type { ChatMessage } from "@plumbus/core";

const messages: ChatMessage[] = [
  { role: "user", content: "Hello" },
  { role: "assistant", content: "Hi — what would you like to record?" },
  { role: "user", content: "I grew up in Boston." },
];

for await (const ev of ctx.ai.streamGenerate({
  prompt: "interview.ask_next_question",
  input: { language: "en", subjectName: "Alex" /* ...other template fields */ },
  messages,
})) {
  if (ev.type === "delta") process.stdout.write(ev.text ?? "");
}
```

`ChatMessage` is a discriminated union: `{ role: 'user'; content }`, `{ role:
'assistant'; content; toolCalls? }`, or `{ role: 'tool'; content; toolCallId; name }`.
The plain user/assistant forms above stay construction-compatible.

### Provider-native tool calling

Pass `tools` (and optionally `toolChoice`, `toolExecution`) to `generate` /
`generateWithUsage`. Both built-in adapters implement caller tools natively — Anthropic
via `tool_use` / `tool_result` + `input_schema`, OpenAI via `tools` / `tool_calls`. Build
each `AITool.parameters` from `zodToProviderJsonSchema(schema).schema`.

```typescript
import type { AITool } from "@plumbus/core";

const tools: AITool[] = [
  { name: "lookupOrder", description: "Look up an order by id",
    parameters: zodToProviderJsonSchema(lookupOrderInput).schema },
];

const result = await ctx.ai.generateWithUsage({
  prompt: "assistant.turn",
  input: { userMessage },
  tools,
  toolExecution: { parallelToolCalls: false },
  outputValidation: "none", // disable output-schema validation during tool rounds
});

if (result.finishReason === "tool_calls") {
  for (const call of result.toolCalls) {
    // call.argumentsStatus is 'parsed' | 'invalid' — only execute 'parsed'
  }
} else {
  // With `tools` present, `.data` is the model's raw text as `{ content: string }` —
  // NOT a schema-validated object. `outputValidation: "none"` (set above, and required
  // during tool rounds) disables output-schema validation, so parse it yourself.
  result.data;
}
```

**Result typing (overloads).** A call with **no** tools returns the flat
`AIFinalGenerateResult<T>` whose `.data` is always present (back-compat). A call **with**
`tools` returns the discriminated union `AIToolEnabledGenerateResult<T>` keyed on
`finishReason` (`'tool_calls'` carries `toolCalls` and no `.data`; otherwise `.data`).

**Bounded loops.** For a full request→tool→observe→request loop, use `runToolLoop`
(`packages/plumbus-core/src/ai/tool-loop.ts`): default `maxRounds` 8, hard maximum 20. On
round exhaustion the final request **omits both `tools` and `toolChoice`** (never
`toolChoice: 'none'`). Invalid-argument calls are never executed and surface as a
`tool_arguments_invalid` observation. A `cache` option is forwarded to every request, so
an agent loop can reuse the cached system prompt and tools across rounds (see
[Prompt caching](#prompt-caching-anthropic--bedrock)).

**Tool observation serialization & truncation cap.** The default observation formatter wraps
tool results in a `{ type: 'untrusted_tool_result', ... }` JSON envelope bounded by
`maxObservationBytes` (default `8192` bytes, minimum floor `512` bytes). `safeJsonStringify`
serializes values in a single pass (replacing circular references with `"[Circular]"` and
`BigInt` values with decimal strings without re-evaluating property getters). When a
successful result exceeds `maxObservationBytes`, it is downgraded to a valid JSON
`{ ok: true, truncated: true, resultPreview }` envelope; binary search selects the largest
UTF-8 prefix that fits within the byte cap without splitting UTF-16 surrogate pairs. Failure
observations include only a generic error `code` and never serialize raw error details.

> `@plumbus/chat`'s Path B tool calling is a **separate** loop (default `maxToolRounds`
> 5); chat does **not** call `runToolLoop`. See [chat policies →
> Tool calling](../chat/policies.md#tool-calling-path-b).

An external adapter that omits the optional `AIProviderAdapter.capabilities` field is
treated as declaring every capability `false` (no tool support).

### Extract (Data Extraction)

```typescript
const orderDetails = await ctx.ai.extract({
  text: "Please ship 5 blue widgets to 123 Main St, NYC 10001",
  schema: z.object({
    quantity: z.number(),
    product: z.string(),
    address: z.string(),
    zipCode: z.string(),
  }),
});
```

### Classify (Categorization)

```typescript
const labels = await ctx.ai.classify({
  text: "My subscription was charged twice this month",
  labels: ["billing", "technical", "account", "general"],
});
// → ["billing"]
```

From core **0.7.4+**, classification supports per-call `provider` and `model`.
See the [packaged agent recipe](../../packages/plumbus-core/instructions/ai-classification.md).

By default, classification uses the configured text provider. Set `provider` to a
registered text provider or a TypeSafe, Laya, or OpenAI Decisions adapter registered
under `decisions.providers`; `model` optionally overrides that provider's model selection.

```typescript
const labels = await ctx.ai.classify({
  text: "My subscription was charged twice this month",
  labels: ["billing", "technical", "account", "general"],
  provider: "typesafe", // registered under decisions.providers
  model: "jev-1.13.0", // optional endpoint-supported model ID
  threshold: 0.5,
});
```

For Laya, use `provider: "laya", model: "auto"` for automatic language routing,
or an explicit checkpoint configured on your server. For OpenAI's Decisions API
(public beta), register `@plumbus/ai-decision-openai` under a decision key such as
`"openai-decisions"` and use `provider: "openai-decisions", model: "gpt-6-luna"`.
For a generative provider, use e.g. `provider: "openai", model: "gpt-6-sol"` and omit
`threshold`; the decision key must differ from that text provider's name.
Model resolution is per-call → `decisions.defaultModel` → adapter default for
decision providers, or per-call → AI `defaultModel` → adapter default for text providers.

Decision providers score each label independently in one request. The result is
every label with probability greater than or equal to `threshold` (default `0.5`),
in input order; it can be empty or contain multiple labels. `threshold` must be
between 0 and 1 and is only supported for decision providers. Native classification
accepts 1–256 nonempty labels and uses the same validation, security, budgets,
cancellation, and accounting as `decide()`, with one `classify` cost record.
See [decision provider registration](decision-providers.md).

### Retrieve (RAG)

```typescript
const docs = await ctx.ai.retrieve({
  query: "How to reset password?",
});
// → [{ content: "...", source: "docs/auth.md", score: 0.94, metadata: {...} }]
```

## AI Providers

### Multi-Provider Setup

Plumbus supports multiple AI providers simultaneously. Each prompt can specify which provider to use via `model.provider`; prompts without a provider field use the configured default.

For OpenAI chat completions, Plumbus maps prompt `maxTokens` to the provider-specific request
field expected by the selected model. Older models receive `max_tokens`; newer completion models
such as `gpt-5*` and `o*` receive `max_completion_tokens`. Core 0.7.5+ adds this handling for
`gpt-6*`. Separately, OpenAI `gpt-5.5+` models only accept the API default temperature (`1`), so
Plumbus omits `temperature`
from the request for those models. In core 0.7.5+, GPT-6 models omit `temperature` while
reasoning is active or left at the model default, but retain a configured temperature when
reasoning is explicitly disabled. Earlier `gpt-5` lines (for example `gpt-5.4-mini`) still receive
the configured temperature.

Optional `model.reasoning` is provider-neutral. OpenAI retains Chat Completions
for compatible requests and uses the Responses API when caller tools require
active reasoning, including GPT-5.6 default reasoning. Core 0.7.5+ applies the same routing to
GPT-6 default reasoning. Stateless tool rounds request and replay encrypted reasoning items
through provider continuation state.
Anthropic maps disabled/effort/budget to `thinking` and
`output_config.effort`. Adapter-level
incompatibilities fail locally with `AIInvalidRequestError`; model-specific limitations remain
provider errors, except for the models listed below. The adapter uses bounded model-family
detection only for provider-specific transport and parameter compatibility. The same override
can be supplied via `resolveAiOverrides` / `promptOverrides`.

Core 0.7.9 checks GPT-6 reasoning settings that these models reject before sending the request (GPT-6.2 Astra and Sol from core 0.8.7):

| Model | Accepted | Fails locally with `AIInvalidRequestError` |
| --- | --- | --- |
| `gpt-6.1-terra`, `gpt-6-sol`, `gpt-6-luna` | disabled (`none`), efforts `low` to `max` | effort `minimal` |
| `gpt-6.2-astra`, `gpt-6.2-sol`, `gpt-6-astra`, `gpt-6.1-sol` | efforts `low` to `max` | disabled (these models have no `none` effort; use `low`), effort `minimal` |

GPT-6.2 Astra, GPT-6.2 Sol, GPT-6 Astra, GPT-6.1 Sol and GPT-6.1 Terra support tool calls only through the Responses API, which Plumbus
already uses for tool calls with active or default reasoning.

From GPT-6.2, the Responses API places top-level `instructions` **after** `input`. In core 0.8.7+, for
`gpt-6.2-*` and later models, Plumbus sends the system prompt as the first `developer` item in
`input` instead, so it stays ahead of the conversation and inside the prompt-cache prefix. Earlier
models keep receiving it as `instructions`. Chat Completions requests are unchanged. Source:
[GPT-6.2 guide](https://developers.openai.com/api/docs/guides/latest-model).

The models below return HTTP 400 for any `temperature`, `top_p`, or `top_k` other than the
default, whether or not thinking is on (the adapter sends only `temperature`). In core 0.7.9+
Plumbus sends them no `temperature` at all: not its `0.7` default and not one set on a call or
a prompt, as the OpenAI adapter already does for `gpt-5.5` and later.
It also maps `reasoning` onto what each model accepts:

| Model | `{ mode: 'disabled' }` | `{ mode: 'budget' }` |
| --- | --- | --- |
| `claude-sonnet-5-5` | sent as `thinking: { type: "between_tools" }` | fails locally |
| `claude-haiku-5-5`, `claude-opus-5`, `claude-sonnet-5`, `claude-opus-4-8`, `claude-opus-4-7` | sent as `thinking: { type: "disabled" }` | fails locally |
| `claude-opus-5-5`, `claude-fable-5-1`, `claude-mythos-5-1`, `claude-fable-5`, `claude-mythos-5` | fails locally: thinking cannot be turned off, so lower the effort instead | fails locally |
| `claude-mythos-preview` | fails locally, as above | sent as before (`thinking: { type: "enabled" }`) |

Local failures are `AIInvalidRequestError` with reason `reasoning_disabled_unsupported` or
`reasoning_budget_unsupported`. Effort mode is unchanged on every model. Claude Sonnet 5.5 rejects
`thinking: { type: "disabled" }`; `between_tools` is Anthropic's replacement that turns off
up-front thinking, and its short progress notes between tool calls come back as thinking blocks
that Plumbus passes back on the next tool round. Opus 5, Sonnet 5.5, and Haiku 5.5 accept
thinking off only at effort `high` or below; disabled reasoning sends no effort, so the model
default applies (`high`, or `medium` on Haiku 5.5). Other Claude models, such as
`claude-sonnet-4-5`, `claude-haiku-4-5`, and `claude-opus-4-6`, get the same requests as before.
Sources: [Anthropic thinking](https://platform.claude.com/docs/en/build-with-claude/thinking#sampling-parameters),
[Troubleshooting thinking](https://platform.claude.com/docs/en/build-with-claude/thinking-troubleshooting),
[Effort](https://platform.claude.com/docs/en/build-with-claude/effort).

The legacy `model.reasoningEffort` union and runtime behavior are unchanged: only
`low`, `medium`, and `high`, and only the OpenAI adapter consumes it. Anthropic
continues to ignore that legacy property and keeps its existing `temperature: 0.7`
default unless the new `reasoning` property is explicitly configured, except on the models in
the table above, which never get that default.

```typescript
import { createAIService, createOpenAIAdapter, createProviderAdapter } from "@plumbus/core";
import { createBedrockAdapter } from "@plumbus/ai-bedrock";

const service = createAIService({
  providers: {
    openai: createProviderAdapter("openai", { apiKey: "sk-..." }),
    anthropic: createProviderAdapter("anthropic", { apiKey: "ant-..." }),
    bedrock: createBedrockAdapter({ region: "us-east-1" }),
    // OpenAI-compatible endpoints (Ollama, Azure, …): use createOpenAIAdapter with baseUrl
    ollama: createOpenAIAdapter({
      apiKey: "ollama",
      baseUrl: "http://localhost:11434/v1",
    }),
  },
  defaultProvider: "openai",
});
```

Then in prompt definitions:

```typescript
const writeBio = definePrompt({
  name: "writeBio",
  description: "Write a biography for {{name}}",
  input: z.object({ name: z.string() }),
  output: z.object({ biography: z.string() }),
  model: { provider: "anthropic", name: "claude-sonnet-4-20250514", temperature: 0.7 },
});

const extractFacts = definePrompt({
  name: "extractFacts",
  description: "Extract facts from text",
  input: z.object({ text: z.string() }),
  output: z.object({ facts: z.array(z.string()) }),
  model: { provider: "openai", name: "gpt-4o-mini", temperature: 0.1 },
});
```

`extract()` uses the default provider. `classify()` also uses it unless the call
specifies `provider`; decision adapters are selected from `decisions.providers`.

### Configuration and model resolution

`loadConfig()` reads AI settings from environment variables when building `config/app.config.ts`:

| Variable | Purpose |
|----------|---------|
| `AI_PROVIDER` / `AI_API_KEY` / `AI_MODEL` | Single-provider mode |
| `AI_DEFAULT_PROVIDER` | Multi-provider default (`openai`, `anthropic`, `bedrock` via env) |
| `AI_OPENAI_*` / `AI_ANTHROPIC_*` | Per-provider API keys, base URLs, and default models |
| `AI_BEDROCK_REGION` / `AI_BEDROCK_MODEL` / `AI_BEDROCK_PRICING_FILE` | Bedrock (IAM auth; optional mounted pricing JSON — recommended in containers) |
| `AI_DEFAULT_MODEL` | Global model fallback for all prompts |
| `AI_PROMPT_CACHE` | Default prompt caching for Anthropic / Bedrock: `true`, `false`, or sections such as `system,tools,messages` (see [Prompt caching](#prompt-caching-anthropic--bedrock)) |
| `PROMPT_{NAME}_{FIELD}` | Per-prompt overrides (`PROVIDER`, `MODEL`, `TEMPERATURE`, `MAX_TOKENS`; dots → underscores, uppercased) |

Env discovery supports `AI_OPENAI_*`, `AI_ANTHROPIC_*`, and `AI_BEDROCK_*`. Other `AI_{NAME}_API_KEY` values log a warning and are ignored — wire custom providers programmatically through `createAIService`. Bedrock requires `pnpm add @plumbus/ai-bedrock`.

A present-but-empty OpenAI or Anthropic API-key slot is treated as unset: the slot is skipped so a leftover blank dotenv line does not crash worker boot. If that provider is the default, set a real key.

When an adapter returns `cost` on `ProviderResponse` / stream `done` (Bedrock), `createAIService` uses that value instead of the hardcoded OpenAI/Anthropic `MODEL_PRICING` catalog.

In multi-provider mode the API and workers call `resolveAiOverrides(db)` from
`app/server.ts` before each `generate`, `generateWithUsage` and `streamGenerate`.
Plumbus trims model names and skips empty or whitespace-only values. Generation and streaming use the first nonblank name from the call, the configured prompt override, the prompt definition, the service default, and the adapter default, in that order. Hard spending limits reserve against the model sent to the provider and refuse a missing or unpriced model before dispatch. Embeddings use their own model and adapter default.

For validation errors, incomplete output, and cost records, an explicit request, prompt, or service model takes precedence. Otherwise Plumbus uses the response model for that attempt, falling back to the adapter default and then the adapter name when the response model is blank.

Explicit call parameters win, followed by per-prompt overrides, the prompt's
`model` fields and finally the default model and provider. The hook can replace
individual prompt entries or change either default for that invocation. Returning
`{}` uses the original configuration, even after earlier or concurrent overrides.
All calls continue to use the same cost tracker within the service.

Concurrent generations resolve overrides independently by default. Set
`aiOverridesCacheTtlMs` above zero only if every caller of the service can share
the same overrides. A positive TTL shares in-flight lookups and caches successful
results across calls and context clones until expiry.

Hardcoding `model.provider` and `model.name` in `definePrompt()` is valid when you want the contract to pin a model; omit them when you prefer env-driven resolution.

### Amazon Bedrock (`@plumbus/ai-bedrock`)

> **Full guide:** [Amazon Bedrock (`docs/ai/bedrock.md`)](./bedrock.md) — Runtime vs Mantle, env, IAM, tools/streaming, pricing, k8s, production checklist.

Bedrock is an **optional add-on package**, not part of `@plumbus/core`. Apps that never use Bedrock never install the AWS SDK.

#### Why a separate package (not in core)

| Provider | Lives in | HTTP / SDK | Auth | Cost USD source |
|----------|----------|------------|------|-----------------|
| OpenAI | `@plumbus/core` | `fetch` to OpenAI HTTP API | API key | Core `MODEL_PRICING` catalog |
| Anthropic | `@plumbus/core` | `fetch` to Anthropic HTTP API | API key | Core `MODEL_PRICING` catalog |
| **Bedrock** | **`@plumbus/ai-bedrock`** | **`@aws-sdk/client-bedrock-runtime`** | **IAM / IRSA** (default chain; SDK may also use `AWS_BEARER_TOKEN_BEDROCK`) | **Package-owned rates** (AWS Price List or mounted file) |

OpenAI and Anthropic adapters are lightweight HTTP clients. Bedrock needs the AWS SDK (credential chain, SigV4, Converse / InvokeModel shapes). Pulling that into core would:

- Force every Plumbus app to depend on AWS SDK packages even when they only use OpenAI/Anthropic
- Couple core releases to AWS SDK churn
- Blur the boundary between “framework runtime” and “cloud vendor adapter”

So the split matches other optional peers (`@plumbus/mcp`, `@plumbus/api`, `@plumbus/auth`, voice providers): **install only when you need it**.

```
@plumbus/core                          @plumbus/ai-bedrock
─────────────                          ───────────────────
createAIService                        createBedrockAdapter
createProviderAdapter('openai'|…)      BedrockRuntimeClient (AWS SDK)
createProviderAdapter('bedrock') ──►   Converse / ConverseStream / InvokeModel
  (dynamic createRequire)              Price List fetch OR pricing file
Optional ProviderResponse.cost ◄────── sets cost from usage × rates
MODEL_PRICING (OpenAI/Anthropic only)
```

Core’s optional peer: `"@plumbus/ai-bedrock": "0.3.x"`. The add-on’s required peer: `"@plumbus/core": "0.8.x"` (copy literals — see `packages/plumbus-core/instructions/peer-dependencies.md`). **Runtime floor:** `@plumbus/core` **≥ 0.7.0**; prompt caching through `ctx.ai` needs core **≥ 0.7.9** (earlier cores never pass `cache` to the adapter) and `@plumbus/ai-bedrock` **≥ 0.2.2**.

#### Install and wire

```bash
pnpm add @plumbus/ai-bedrock
```

```bash
AI_DEFAULT_PROVIDER=bedrock
AI_BEDROCK_REGION=us-east-1
AI_BEDROCK_MODEL=anthropic.claude-sonnet-4-5-20250929-v1:0
# Recommended in Kubernetes — mount a normalized pricing JSON:
# AI_BEDROCK_PRICING_FILE=/config/bedrock-pricing.json
```

Or programmatically:

```typescript
import { createAIService } from "@plumbus/core";
import { createBedrockAdapter } from "@plumbus/ai-bedrock";

createAIService({
  defaultProvider: "bedrock",
  providers: {
    bedrock: createBedrockAdapter({
      region: "us-east-1",
      pricingFilePath: process.env.AI_BEDROCK_PRICING_FILE,
    }),
  },
});
```

`createProviderAdapter('bedrock', …)` in core dynamically loads `@plumbus/ai-bedrock` and prints `pnpm add @plumbus/ai-bedrock` if it is missing.

**Inference:** Converse / ConverseStream (chat) and InvokeModel (default Titan Text Embeddings V2).  
**Auth:** AWS default credential chain (env keys, shared config, IRSA, instance role) — there is no `AI_BEDROCK_API_KEY`.  
**Prompts:** same `ctx.ai` / `definePrompt` surface; set `model.provider: 'bedrock'` and a **Bedrock model id** (e.g. `anthropic.claude-sonnet-4-5-20250929-v1:0`), not Anthropic Messages API short names alone.

#### Pricing (Bedrock ≠ Anthropic catalog)

Bedrock Runtime responses include **token usage only** — never USD. Cost recording therefore cannot reuse core’s OpenAI/Anthropic `MODEL_PRICING` table (and must not alias Claude-on-Bedrock to Anthropic API rows — regional rates diverge; e.g. Haiku 4.5 on Bedrock us-east-1 is typically **$1.10**/MTok input vs ~$1.00 on the Anthropic API).

Flow:

1. Adapter receives usage from Converse / stream `done`.
2. `@plumbus/ai-bedrock` looks up rates for the model **family key** (strips `us.` / `eu.` prefixes and dated `-YYYYMMDD-vN:M` suffixes).
3. Sets `cost` on `ProviderResponse` / stream `done`.
4. `createAIService` **prefers** that `cost` over `calculateModelCost()`.

| Mode | How rates load | When to use |
|------|----------------|-------------|
| **Pricing file** (`AI_BEDROCK_PRICING_FILE` / `pricingFilePath`) | Mount normalized JSON; **no** Price List fetch | Kubernetes / locked NetworkPolicy — **recommended** |
| **Auto-download** (default when no file) | Fetch AWS Price List for `AI_BEDROCK_REGION`; memory TTL ~24h | Local dev / clusters with CDN egress |

Price List is **public HTTPS** (no IAM). Host stays `pricing.us-east-1.amazonaws.com`; the path `{region}` is your Bedrock region:

```text
https://pricing.us-east-1.amazonaws.com/offers/v1.0/aws/AmazonBedrock/current/{region}/index.json
https://pricing.us-east-1.amazonaws.com/offers/v1.0/aws/AmazonBedrockFoundationModels/current/{region}/index.json
```

Examples for `us-east-1`:

```text
https://pricing.us-east-1.amazonaws.com/offers/v1.0/aws/AmazonBedrock/current/us-east-1/index.json
https://pricing.us-east-1.amazonaws.com/offers/v1.0/aws/AmazonBedrockFoundationModels/current/us-east-1/index.json
```

**Normalized file (v1)** — small enough for a ConfigMap; generate in CI with `parseAwsOfferRates` from the package (curl both indexes → parse → write JSON):

```json
{
  "version": 1,
  "region": "us-east-1",
  "models": {
    "anthropic.claude-haiku-4-5": {
      "inputPerMTok": 1.1,
      "outputPerMTok": 5.5,
      "kind": "text"
    },
    "amazon.titan-embed-text-v2": {
      "inputPerMTok": 0.02,
      "outputPerMTok": 0,
      "kind": "embedding"
    }
  }
}
```

Parser keeps regional on-demand input/output only (skips Global, batch, latency-optimized, provisioned). Rates are normalized to **USD per 1M tokens**. Unknown models → `cost` `$0` (inference still works). Auto-download failure → `console.warn`, costs stay `$0` until refresh succeeds.

Full curl, one-shot normalize script, ConfigMap sketch, and troubleshooting: [`packages/ai-bedrock/instructions/pricing.md`](../../packages/ai-bedrock/instructions/pricing.md) (in apps: `node_modules/@plumbus/ai-bedrock/instructions/pricing.md`). Package boundary and IAM: [`packages/ai-bedrock/instructions/framework.md`](../../packages/ai-bedrock/instructions/framework.md).

#### What stays the same for app code

Business logic still uses `definePrompt`, `ctx.ai.generateWithUsage`, chat, and RAG. You do **not** call the Bedrock SDK from app code — only register the adapter (env discovery or `createBedrockAdapter`).

**Live smoke (monorepo):** [`examples/ai-bedrock-smoke`](../../examples/ai-bedrock-smoke) — real calls against temporary credentials you put in a local `.env` (never commit it).

**Two AWS surfaces (do not confuse them):**

| Surface | Auth | Plumbus entry | Smoke mode |
|---------|------|---------------|------------|
| Bedrock Runtime (Converse / InvokeModel) | IAM / IRSA | `@plumbus/ai-bedrock` → `createBedrockAdapter` | `runtime` |
| Bedrock Mantle (OpenAI-compatible `bedrock-mantle.*.api.aws`) | Console `OPENAI_API_KEY` + `OPENAI_BASE_URL` | `@plumbus/core` → `createOpenAIAdapter` | `mantle` |

A console export that sets `OPENAI_API_KEY=bedrock-api-key-…` and `OPENAI_BASE_URL=https://bedrock-mantle.<region>.api.aws/v1` is **Mantle**, not `@plumbus/ai-bedrock`.

### Transient Provider Failures

Plumbus automatically retries transient upstream provider responses for AI requests. OpenAI-compatible and Anthropic adapters retry status codes `408`, `429`, `500`, `502`, `503`, and `504` with short exponential backoff before failing the request.

If those retries are exhausted, the capability returns a retryable internal error with HTTP status `503` so clients can tell the user the AI provider is temporarily unavailable and invite them to try again.

### Single Provider (Legacy)

For single-provider setups, use `singleProviderConfig()`:

```typescript
import { createAIService, singleProviderConfig, createOpenAIAdapter } from "@plumbus/core";

const service = createAIService(singleProviderConfig(
  createOpenAIAdapter({ apiKey: "sk-..." }),
  { defaultModel: "gpt-4o-mini" },
));
```

### OpenAI

```typescript
import { createOpenAIAdapter } from "@plumbus/core";

const openai = createOpenAIAdapter({
  apiKey: process.env["OPENAI_API_KEY"]!,
  model: "gpt-4o-mini",
  baseUrl: "https://api.openai.com/v1",  // optional
});
```

### Anthropic

```typescript
import { createAnthropicAdapter } from "@plumbus/core";

const anthropic = createAnthropicAdapter({
  apiKey: process.env["ANTHROPIC_API_KEY"]!,
  model: "claude-sonnet-4-20250514",
});
```

### OpenAI-Compatible (Ollama, Azure, etc.)

Custom OpenAI-compatible providers use `createOpenAIAdapter` explicitly:

```typescript
import { createOpenAIAdapter } from "@plumbus/core";

const ollama = createOpenAIAdapter({
  apiKey: "ollama",
  baseUrl: "http://localhost:11434/v1",
  model: "llama3",
});
```

### Listing Available Models

`adapter.listModels()` hits the provider's `/v1/models` endpoint and joins the
live id list against the framework's pricing catalog. The `kind` of each model
comes from the pricing-page section it appears under — no name-pattern matching.

```typescript
const openai = createOpenAIAdapter({ apiKey: process.env["OPENAI_API_KEY"]! });

// All models the API key can see, with kind + pricing.
const everything = await openai.listModels!();

// Just embedding models.
const embeddings = await openai.listModels!({ kind: "embedding" });

// Multiple kinds at once.
const callable = await openai.listModels!({ kind: ["text", "embedding"] });
```

Each returned `ProviderModel` carries:

```typescript
{
  id: "text-embedding-3-small",
  provider: "openai",
  kind: "text" | "embedding" | "moderation" | "image" | "audio" | "unknown",
  inputPerMTok: 0.02,        // null if the model isn't in the pricing catalog
  outputPerMTok: 0,          // null if the model isn't in the pricing catalog
  createdAt: "2024-01-25T19:38:00.000Z",
  ownedBy: "openai",         // OpenAI only
  displayName: "...",        // Anthropic only
}
```

**Filter semantics — official vs. custom endpoints:**

| Scenario                                          | No filter   | `{ kind: 'embedding' }`               |
| ------------------------------------------------- | ----------- | ------------------------------------- |
| Official OpenAI / Anthropic                       | Everything  | Just embeddings (unknowns excluded)   |
| Custom OpenAI-compatible                         | Everything  | Catalog matches **+ all unknowns**    |

"Official" means `baseUrl === 'https://api.openai.com/v1'` for OpenAI and
`baseUrl === 'https://api.anthropic.com/v1'` for Anthropic. Any other base URL
is considered custom, and a `kind` filter will return unknown-kind models
alongside the catalog matches — useful when running Ollama or similar where
the framework can't classify the live ids.

**Error handling.** If the endpoint 404s (Azure OpenAI uses a different path,
some corporate proxies don't implement `/v1/models`) or the network fails, the
method returns `[]` and emits a single `console.warn` rather than throwing —
so a settings UI can render "no models" cleanly.

`listModels` is **optional** on `AIProviderAdapter`. Custom adapters that
don't implement it still satisfy the interface; callers should check with
`if (adapter.listModels)` before invoking.

## Output Validation

AI outputs are validated against the prompt's Zod output schema. On failure, the framework retries with an enriched prompt.

Before validation, the runtime now does a conservative normalization pass for structured JSON responses: it strips surrounding markdown code fences, extracts the JSON object if the model added prefatory text, and escapes raw control characters inside string fields. This recovers common provider quirks without silently accepting obviously truncated payloads.

When using `responseFormat: 'json'` (OpenAI's json_object mode), the framework automatically injects "Respond with a valid JSON object." into the prompt if the word "json" is not already present. This prevents the OpenAI API error requiring "json" in the prompt text.

### Strict Structured Outputs

Set `enableStrictStructuredOutputs: true` on `createAIService()` to have Plumbus convert each registered prompt's Zod output schema into provider-compatible JSON Schema and pass it to providers that support constrained decoding.

- OpenAI-compatible providers receive `response_format: { type: "json_schema", json_schema: { strict: true, ... } }`.
- Anthropic receives `output_config.format: { type: "json_schema", schema: ... }`.
- Single-string-field outputs such as `z.object({ content: z.string() })` **and bare `z.string()` outputs** stay in plain text mode for `generate` / `streamGenerate` and are not constrained.
- Prompts can opt out with `disableStrictStructuredOutputs: true` when their schema cannot fit the provider JSON Schema subset.
- Prompts can require strict mode with `requireStrictStructuredOutputs: true` — the AI service refuses to run the prompt unless it can send a provider JSON Schema, preventing silent fallback to prompt-only JSON instructions.
- Transport can be switched with `structuredOutputTransport: "tool"` to use strict tool-call arguments instead of `response_format`, for provider/prompt combinations where JSON-schema response content is weak but tool calls are reliable.

The conversion is also exposed as a standalone helper:

```typescript
import { zodToProviderJsonSchema, ProviderJsonSchemaError } from "@plumbus/core";

const { schema, warnings } = zodToProviderJsonSchema(myZodSchema, {
  promptName: "classifyTicket",
});
```

Returns a `ProviderJsonSchemaResult` with the converted JSON Schema and any constraint warnings. Throws `ProviderJsonSchemaError` if the input schema cannot be safely converted (e.g. unsupported union shapes, Anthropic complexity limits exceeded).

For static Zod schemas (including eager combinators such as `.partial()`, `.required()`, `.pick()`, `.omit()`, `.strict()`, `.passthrough()`, and `.describe()`), `zodToProviderJsonSchema` caches results by schema identity and `keepConstraints` mode, validates `ZodObject` shapes (including `_def.shape` replacement) and the backing collections of enums, native enums, unions (including all-enum union members), and tuples (including in-place edits and `_def.values`/`_def.options`/`_def.items` replacement) on cache hits so mutated shapes or collections recompute cleanly, and returns each caller its own copy, which it may change. Other in-place `_def` mutations (such as `checks.push(...)`, `description`, `unknownKeys`, or inner wrapper targets) are not tracked and require constructing a new schema. Schemas containing `z.late.object()`, `.extend()`, `.merge()`, `ZodDefault`, `ZodLazy`, `ZodEffects`, `ZodCatch`, Proxy-backed shapes or collections, or accessor-backed object shapes or collections bypass caching and freezing (with object/array/class-instance default values cloned) so dynamic getters, defaults, effects, catches, and lazy definitions are evaluated fresh on each call without freezing or aliasing application-owned default values.

The converter enforces provider-safe schema rules before a request is sent: every object gets `additionalProperties: false`, unsupported numeric and string constraints are moved into field descriptions, `minItems` is clamped to `0` or `1`, and Anthropic's complexity counters are checked locally. If a model refuses a structured request, Plumbus throws `AIRefusalError`.

`AIIncompleteOutputError` is thrown when a provider stops due to `finish_reason: "length"` / `stop_reason: "max_tokens"` **and the call was a structured-output request** — that is, `responseFormat: "json"` or a `responseSchema` was set. Truncated JSON has no recovery path the framework can safely take, so it surfaces as an error instead of a generic parse failure. Free-text prompts (no schema, no JSON mode) hit the same provider stop reason but return the partial content unchanged; if you want them to fail loud you can inspect `AIStreamEvent.finishReason` on the `done` event, or `ProviderResponse.finishReason` on a direct adapter call.

```typescript
import { generateWithValidation } from "@plumbus/core";

const result = await generateWithValidation({
  provider: openaiAdapter,
  prompt: classifyTicket,
  input: { ticketText: "My card was charged twice" },
  maxRetries: 2,
});
```

```
Provider response
       │
       ▼
Normalize JSON-like payload
  │
  ▼
Parse as JSON
       │
       ▼
Zod validation
       │
  ┌────┼──────┐
  │           │
Valid       Invalid
  │           │
  ▼           ▼
Return     Retry with error context
            (up to maxRetries)
```

## Cost Tracking

Every AI call is metered. Cost resolution:

1. If the adapter returns `cost` on the provider / stream response (**Bedrock** via `@plumbus/ai-bedrock`), that USD value wins.
2. Otherwise `estimateModelCost()` uses the built-in OpenAI/Anthropic `MODEL_PRICING` table.
3. Unknown models (e.g. local Ollama) → no catalog price (`cost: 0, costAvailable: false` in legacy numeric results; `null` in ledger rows); explicitly free providers may report `cost: 0`.

Bedrock APIs never include dollars — only token usage. See [Amazon Bedrock](#amazon-bedrock-plumbusaibedrock) and `packages/ai-bedrock/instructions/pricing.md` for Price List URLs and the mounted pricing-file recipe.

When the request and service leave the model unset, Plumbus uses each completion’s response model for pricing. The final model appears in the result and ledger. For streams, the OpenAI and Anthropic adapters expose their configured or built-in `defaultModel`. Custom adapters can declare this optional field too. Hard spending limits still require a model with a known price before dispatch.

### Automatic Per-Request Cost

`generateWithUsage()` returns a `cost` field with the dollar amount calculated from actual token usage:

```typescript
const { data, usage, cost } = await ctx.ai.generateWithUsage({
  prompt: "analyzeTicket",
  input: { text: input.body },
});
// cost = 0.00234 (USD)
```

For OpenAI/Anthropic, cost comes from `estimateModelCost()` and the built-in table. The table records **standard-tier** rates only — Batch, Flex, Fast mode, and regional processing uplifts are not modelled. `gpt-5.4`, `gpt-5.4-pro`, `gpt-5.5`, `gpt-5.5-pro`, `gpt-5.6-sol` (including the `gpt-5.6` alias), `gpt-5.6-terra`, `gpt-5.6-luna`, and the GPT-6 models apply their documented long-context premium above 272K input tokens. Other OpenAI models list no long-context price and use the base rate at any length. GPT-6 rates were checked on 2026-11-18, other OpenAI rates on 2026-11-02, and current Anthropic rates on 2026-10-08; the remaining catalog was last synced on 2026-09-10. Run the `update-model-pricing` skill to refresh rates.

The GPT-6 models use these USD rates per million tokens for requests with at most 272,000 input tokens:

| Model | Input | Cached input | Cache writes | Output |
| --- | --- | --- | --- | --- |
| `gpt-6.2-astra` | $8 | $0.40 | $10 | $40 |
| `gpt-6.2-sol` | $2 | $0.10 | $2.50 | $10 |
| `gpt-6-astra` | $10 | $1 | $12.50 | $50 |
| `gpt-6.1-sol` | $2 | $0.10 | $2.50 | $10 |
| `gpt-6.1-terra` | $1 | $0.05 | $1.25 | $5 |
| `gpt-6-sol` | $2 | $0.20 | $2.50 | $10 |
| `gpt-6-luna` | $0.10 | $0.01 | $0.125 | $0.50 |

Above 272,000 input tokens, input/cache rates double and output rates multiply by 1.5 for the **whole request**. Normalized input includes cache reads and writes once. The existing `-YYYYMMDD` pricing fallback also applies to these entries; no additional API aliases are introduced. Their rates are independent of GPT-5.6 Sol's promotional window. GPT-6.2 Astra, GPT-6.2 Sol, GPT-6.1 Sol and GPT-6.1 Terra cache reads cost **0.05x** input. Cache writes are priced at the 30-minute retention rate (1.25x input); OpenAI's 12-hour cache writes (2.5x) are not modelled.

The trusted-access specialized models follow the same 272K premium: `gpt-6-cyber` costs $20 input / $2 cached / $100 output. `gpt-6-rosalind` uses OpenAI's promotional $10 / $1 / $50 rates before January 1, 2027 UTC (OpenAI guarantees them at least through December 31, 2026), then its regular $15 / $1.50 / $75. The legal configurations (`gpt-6-astra-law`, `gpt-6.2-astra-law`) are not cataloged.

Sources: [OpenAI pricing](https://developers.openai.com/api/docs/pricing), [GPT-6.2 Astra](https://developers.openai.com/api/docs/models/gpt-6.2-astra), [GPT-6.2 Sol](https://developers.openai.com/api/docs/models/gpt-6.2-sol), [GPT-6 Cyber](https://developers.openai.com/api/docs/models/gpt-6-cyber), [GPT-6 Astra](https://developers.openai.com/api/docs/models/gpt-6-astra), [GPT-6.1 Sol](https://developers.openai.com/api/docs/models/gpt-6.1-sol), [GPT-6.1 Terra](https://developers.openai.com/api/docs/models/gpt-6.1-terra), [GPT-6 Sol](https://developers.openai.com/api/docs/models/gpt-6-sol), [GPT-6 Luna](https://developers.openai.com/api/docs/models/gpt-6-luna).

The September 10 refresh adds GPT-6 Astra, GPT-5.6 Cyber, Claude Fable 5.1, and Claude Mythos 5.1. GPT-5.6 Sol uses the bundled $4/$20 input/output rates ($0.40 cached input) before November 29, 2026, then falls back to its regular $5/$30 rates ($0.50 cached input). Sonnet 5 stays at $2/$10: Anthropic cancelled its planned September increase. Published cache-read rates are also included. Sources: [OpenAI pricing](https://developers.openai.com/api/docs/pricing), [Anthropic pricing](https://platform.claude.com/docs/en/about-claude/pricing). Legacy entries absent from the current pages are retained for compatibility, not treated as newly verified rates.

The [core 0.7.0 changelog](../../packages/plumbus-core/CHANGELOG.md#ai-pricing-and-accounting) lists the exact before/after catalog and cache-read rates, alias behavior, and accounting corrections.

The September 23 Opus update adds `claude-opus-5-5` with these standard USD rates per million tokens:

| Model | Input | Cached input | 5-minute cache writes | Output |
| --- | --- | --- | --- | --- |
| `claude-opus-5-5` | $4 | $0.20 | $5 | $20 |

Opus 5.5 cache reads cost **0.05x** input, rather than the usual 0.1x. Its rates stay flat throughout the 1M-token context window. Opus 5 and 4.5–4.8 retain $5 input / $0.50 cached input / $25 output; legacy Opus 4/4.1 retain $15 / $1.50 / $75. The existing `-YYYYMMDD` pricing fallback also covers Opus 5.5; it does not introduce new API aliases. Sources: [Anthropic pricing](https://platform.claude.com/docs/en/about-claude/pricing), [Opus 5.5 model documentation](https://platform.claude.com/docs/en/models/opus-5-5/overview).

The October 8 update adds Claude Sonnet 5.5 and Claude Haiku 5.5:

| Model | Input | Cached input | 5-minute cache writes | Output |
| --- | --- | --- | --- | --- |
| `claude-sonnet-5-5` | $2 | $0.10 | $2.50 | $10 |
| `claude-haiku-5-5`, prompts up to 100,000 tokens | $0.10 | $0.01 | $0.125 | $0.50 |
| `claude-haiku-5-5`, prompts over 100,000 tokens | $0.50 | $0.05 | $0.625 | $2.50 |

Sonnet 5.5 cache reads cost **0.05x** input, and its rates stay flat throughout the 1M-token context window. Haiku 5.5 is priced by prompt length: above 100,000 input tokens (cache reads and writes included) every token in the request uses the higher row, five times the base rates. Sources: [Anthropic pricing](https://platform.claude.com/docs/en/about-claude/pricing), [Sonnet 5.5](https://platform.claude.com/docs/en/models/sonnet-5-5/overview), [Haiku 5.5](https://platform.claude.com/docs/en/models/haiku-5-5/overview).

### Cached Token Pricing

When providers return cache information, the framework adjusts pricing automatically:

- **Cached input tokens** (prompt cache hits) use the published model-specific price when available, defaulting to **0.1x** input. Opus 5.5, Sonnet 5.5, GPT-6.1 Sol/Terra, and GPT-6.2 Astra/Sol use **0.05x**; Fable 5.1 and Mythos 5.1 use **0.025x**; several older OpenAI models use **0.25x** or **0.5x**.
- **Cache write tokens** (new cache entries) are charged at **1.25x** the base input rate, matching Anthropic five-minute caching and OpenAI GPT-5.6 and later. One-hour cache-write pricing is not separately modelled.
- Standard (non-cached) input tokens are charged at the full base rate

**Request-side marks:** OpenAI caches automatically. For Anthropic and Bedrock Claude, enable `cache` on the call, or set `AI_PROMPT_CACHE` / `createAIService({ cache })`, so Plumbus emits `cache_control` / `cachePoint` — see [Prompt caching](#prompt-caching-anthropic--bedrock). Without those marks, Anthropic responses report zero cached tokens even though pricing fields exist, and Bedrock caching is best effort.

The framework parses cache data from provider responses:
- **OpenAI**: `usage.prompt_tokens_details.cached_tokens` (Responses: `usage.input_tokens_details.cached_tokens`). In core 0.7.9+, `cache_write_tokens` from the same object becomes `cacheWriteTokens` for GPT-5.6 and GPT-6 models, the models OpenAI bills for cache writes; earlier models have no cache-write charge, so their writes stay ordinary input.
- **Anthropic**: `usage.cache_read_input_tokens` and `usage.cache_creation_input_tokens`
- **Bedrock**: cache token fields on Converse usage (when present); `@plumbus/ai-bedrock` applies the same ~0.1× / 1.25× multipliers against Bedrock rates
### Long Context Premium

The OpenAI models with a long-context premium (`gpt-5.4`, `gpt-5.4-pro`, `gpt-5.5`, `gpt-5.5-pro`, the three GPT-5.6 models, and the GPT-6 models) use a strict **greater than 272,000 input tokens** threshold. At exactly 272,000 tokens the base rates still apply; above it, input, cache reads and cache writes cost 2x, and output costs 1.5x, for the full request.

Claude Haiku 5.5 uses the same strict boundary at **100,000 input tokens** but with its published rates instead of the multipliers: above it, input, cache reads, cache writes, and output all cost 5x the base rates for the full request.

For Claude Sonnet 4 and Claude Sonnet 4.5, Anthropic charges a premium when total input exceeds 200K tokens:

- Input rate: **2x** standard
- Output rate: **1.5x** standard

The framework detects this automatically based on the model name and total input token count. Normalized input already includes cache reads/writes, which are counted once when checking the long-context threshold. Thresholds apply per provider request: validation retries and a streaming validation fallback are priced request by request and then added up, so two 60K-token Claude Haiku 5.5 attempts both pay the up-to-100K rates.

### Budget Enforcement

> These budgets are estimates kept in one process: parallel calls can exceed them and a restart forgets them. For a limit that holds, use [hard spending limits](./spending-limits.md).

Successful generation (including streaming and validation fallback), extraction, and classification record adapter-supplied USD cost, falling back to catalog estimates for known models. Both stream and fallback usage/cost are included in the final streaming result and ledger row. Explicit zero cost is valid for free/local providers. Unpriced providers record `null` and remain usable without dollar caps; an adapter for a known-free provider can report `cost: 0` to participate in a shared dollar budget.

Token checks and hard spending reservations that refuse a request before the first provider call create no ledger row and do not fire `onAICostRecorded`. If a later validation retry is refused, truncated, or fails, the service still records earlier usage and charges, including any original stream. When a failed call includes both priced and unpriced attempts, the ledger separates them into two rows. This preserves known charges and keeps dollar caps blocked for uncertain spend, including a dispatched retry that fails without reporting usage.

When a dollar cap is configured, any prior unpriced row in its scope prevents further requests, including when other rows have known costs. A fresh budget starts at zero; a zero-dollar cap blocks calls. Token pre-checks estimate input from UTF-8 request bytes divided by four plus the requested output cap, including validation retries. These are estimates, not tokenizer-exact bounds. In-memory budgets are process-local pre-checks, not atomic spend reservations across concurrent workers; persist and coordinate a ledger for a deployment-wide hard cap.

```typescript
import { createCostTracker } from "@plumbus/core";

const tracker = createCostTracker({
  dailyCostLimit: 50.0,
});

// Token-oriented pre-check
const check = tracker.checkBudget({
  tenantId: "project-123",
  estimatedTokens: 1500,
});
if (!check.allowed) {
  console.error(check.reason);
}
```

`checkBudget()` now also accepts `estimatedCostUsd` for non-token workloads. Voice/media layers should calculate normalized USD with their own pricing helper, then pre-check the shared daily cap before opening a realtime session or calling STT/TTS:

```typescript
const mediaCheck = tracker.checkBudget({
  tenantId: "project-123",
  estimatedCostUsd: 0.42,
});
```

Inside an `ExecutionContext`, prefer the AI service helper:

```typescript
ctx.ai.checkProviderCostBudget({
  estimatedCostUsd: 0.42,
});
```

Cost records (`AICostRecord`) include:
- `promptName`, `provider`, `model`, `operation` (`"generate" | "extract" | "classify" | "embed" | "transcribe" | "synthesize" | "transport"`)
- `usage` — input/output token counts including `cachedInputTokens` / `cacheWriteTokens`
- `mediaUsage` — optional voice/media billing units (`audioInputSeconds`, `audioOutputSeconds`, `characters`, `connectionMinutes`, `participantMinutes`)
- `cost` (USD) and `latencyMs`
- `timestamp`, `tenantId`, `actor`
- `status` — `"success" | "failed" | "refused" | "incomplete"`. Failed rows still represent real provider-side spend and count toward `dailyCostLimit`. Defaults to `"success"` for records created without an explicit status.
- `errorMessage` — short description when `status !== "success"`
- `fallbackUsed?: boolean` — set when a streaming `generate` call fell back to a non-streaming retry after the streamed text failed JSON/schema validation. Both attempts are billed; this flag is the duplicate-billing signal.

### Per-call cost context

Pass `costContext` on any `ctx.ai.*` call to attach billing metadata to the recorded `AICostRecord`. Useful for sharded ledgers and per-project cost rollups:

```typescript
import type { AICostContext } from "@plumbus/core";

await ctx.ai.generate({
  prompt: "summarizeTicket",
  input: { body: input.body },
  costContext: {
    projectId: input.projectId,
    serviceArea: "support",
    operationName: "summarize",
    relatedEntityType: "Ticket",
    relatedEntityId: input.ticketId,
  },
});
```

All fields are optional. Same shape is accepted on `generate`, `generateWithUsage`, `streamGenerate`, `extract`, and `classify`.

### Persisting a ledger with `onAICostRecorded`

Install `onAICostRecorded` on `ServerConfig` to receive every cost record after the in-memory tracker has been updated — including failure-path rows. The framework passes the active DB connection so you can write the ledger row in the same transactional scope as your domain data:

```typescript
import { createServer } from "@plumbus/core";

createServer({
  // ...
  onAICostRecorded: async (record, costContext, db) => {
    await db.insert(aiLedgerTable).values({
      ...record,
      projectId: costContext?.projectId,
      operationName: costContext?.operationName,
    });
  },
});
```

Hook errors are caught and logged; they never propagate to the AI caller.

### Voice / Media Costs

Voice integrations should write into the same ledger as text AI calls instead of maintaining a separate cost path. Use `ctx.ai.recordProviderCost(...)` when the provider interaction did not flow through `generate*`, `extract`, or `classify`:

```typescript
await ctx.ai.recordProviderCost(
  {
    model: "livekit-cloud",
    provider: "livekit",
    operation: "transport",
    usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
    mediaUsage: {
      connectionMinutes: sessionMinutes,
      participantMinutes: sessionMinutes * participantCount,
    },
    cost: transportUsd,
    latencyMs: sessionDurationMs,
  },
  {
    projectId,
    serviceArea: "voice",
    operationName: "voice.transport",
    relatedEntityType: "VoiceSession",
    relatedEntityId: sessionId,
  },
);
```

Typical voice operations are:

- `transcribe` for STT usage, usually with `mediaUsage.audioInputSeconds`
- `synthesize` for TTS usage, usually with `mediaUsage.characters` and/or `mediaUsage.audioOutputSeconds`
- `transport` for realtime session infrastructure, usually with `mediaUsage.connectionMinutes` and `mediaUsage.participantMinutes`

This keeps `onAICostRecorded` hooks, tenant rollups, and budget dashboards on one shared cost schema across text and voice workloads.

For the voice-specific runtime, provider, and security guidance, see:

- [`docs/voice/README.md`](../voice/README.md)
- [`docs/voice/cost-tracking.md`](../voice/cost-tracking.md)
- [`docs/voice/security.md`](../voice/security.md)

### Upgrading to `@plumbus/core` 0.6.0

`0.6.0` widens `AICostRecord.operation` with `transcribe`, `synthesize`, and `transport`. That is a **type-level breaking change** for apps that exhaustively `switch` on `operation` or persist it against a closed four-value set. Runtime behavior for existing text-AI workloads is unchanged.

**If you own a cost ledger or dashboard:**

1. Extend filters, enums, and exhaustive switches to include the three new operation kinds.
2. Allow optional `mediaUsage` on stored rows (seconds, characters, participant-minutes).
3. Route voice/media spend through `ctx.ai.recordProviderCost(...)` so `onAICostRecorded` stays the single hook.
4. Pre-check shared USD caps with `ctx.ai.checkProviderCostBudget({ estimatedCostUsd })` before opening realtime sessions or calling STT/TTS.

For that historical 0.6.0 release, `@plumbus/voice` `0.3.x` peered on `@plumbus/core` `0.6.x`. `@plumbus/chat`, `@plumbus/knowledge-base`, `@plumbus/browser-extension`, `@plumbus/mcp`, and `@plumbus/api` declare `0.5.x || 0.6.x` and install alongside core **0.6.x**. `@plumbus/chat` **0.1.11+** needs core **≥ 0.6.11** at runtime (tool protocol / `updateWhere`) even though its declared peer was wider. These are historical ranges; current installations use the [stabilization family](../upgrading-stabilization.md).

### Deterministic sampling with `seed`

For OpenAI-compatible providers (including xAI Grok), pass `seed` to pin reproducible output. Combined with `temperature: 0`, identical `{ seed, temperature, model, prompt }` tuples produce the same tokens. Ignored by providers that do not support it.

```typescript
const { data } = await ctx.ai.generateWithUsage({
  prompt: "planTimeline",
  input: { events },
  seed: 42,
});
```

## RAG Pipeline

### Ingestion

The [ingest CLI](../cli/commands.md#plumbus-rag-ingest) uses the single-provider `ai` settings for OpenAI embeddings. Supply the app's persistent index in `app/rag/index.ts` or `app/rag/index.js`. For example, given an app-owned `persistentStore` implementing `VectorStore`:

```typescript
// app/rag/index.ts
import type { VectorStore } from "@plumbus/core";
import { persistentStore } from "./store.js";

export const vectorStore: VectorStore & { durable: true } = {
  durable: true,
  insert: (chunks) => persistentStore.insert(chunks),
  search: (embedding, options) => persistentStore.search(embedding, options),
  deleteByDocumentId: (id) => persistentStore.deleteByDocumentId(id),
};
```

Only declare `durable: true` when `insert` waits for the write to commit. The CLI checks this declaration before embedding and trusts the app's storage implementation. Use the same index and embedding model in the pipeline supplied to `createAIService` for `ctx.ai.retrieve`. The CLI calls an optional `vectorStore.close()` when ingestion finishes or fails.

```bash
plumbus rag ingest ./docs/guide.md --corpus help-docs --source knowledge-base --classification internal
```

For programmatic ingestion, the following example uses an in-memory store for a single process. Use a persistent store for retrieval across processes.

```typescript
// Programmatic
import { createRAGPipeline, createInMemoryVectorStore } from "@plumbus/core";

const vectorStore = createInMemoryVectorStore();
const rag = createRAGPipeline({
  provider: openaiAdapter,
  vectorStore,
  chunkConfig: { maxChunkSize: 1000, overlap: 200 },
  embeddingBatchSize: 100, // max chunks embedded per provider call (default: 100)
  embedConcurrency: 1,     // opt-in concurrent embedding batches during ingest (default: 1)
  insertPerBatch: false,   // 0.8.9+: set true to write each batch immediately instead of one atomic insert
});

await rag.ingest({
  documentId: "guide-001",
  content: "Document text...",
  source: "docs/guide.md",
  metadata: { category: "help" },
});
```

> **Tuning `embedConcurrency`:** Defaults to `1` (sequential batches) to preserve predictable provider rate-limit and spend behavior — especially with providers that already fan out internally (such as Bedrock's default concurrency of 4, where `embedConcurrency: 8` can reach 32 in-flight requests). Setting `embedConcurrency > 1` runs up to N `provider.embed()` batches concurrently while preserving deterministic chunk order, serializing `onEmbeddingCost` callbacks, and aborting the shared `AbortSignal` on the first error or caller abort (in-flight sibling cancellation depends on the provider adapter honoring `request.signal`; adapters that ignore `signal`, such as Bedrock's `embed()`, still complete already-dispatched batches). When combined with `insertPerBatch: true`, scheduling is bounded to a sliding window of `embedConcurrency` batches ahead of the next uninserted batch so slow early batches cannot cause unbounded memory growth.

### Chunking

Documents are split into overlapping **character**-sized chunks:

```
┌─────────────────────────────────────────┐
│            Source Document               │
│                                         │
│  Chunk 1 (maxChunkSize chars)           │
│  ████████████████████                   │
│                 ████ ← overlap (chars)  │
│                 ████████████████████    │
│                 Chunk 2                 │
│                              ████       │
│                              ██████████ │
│                              Chunk 3    │
└─────────────────────────────────────────┘
```

### Retrieval

`createExecutionContext` binds framework AI services to the executing `auth.tenantId` and `auth.userId` for retrieval, budgets, and ledger attribution, using a fresh service rather than mutating shared state. Custom AI service wrappers must preserve `withContext` if they wrap a framework service. Caller-supplied metadata filters cannot override the tenant namespace. The shipped vector store and pipeline both enforce exact tenant matching; a missing tenant retrieves only documents ingested without a tenant, never all tenants. Tag tenant-owned documents at ingest (`tenantId` or CLI `--tenant-id`). No production pgvector search adapter is shipped; custom stores must apply the same predicate before ranking/limiting results, and the pipeline rechecks returned chunks.

The shipped `createInMemoryVectorStore()` precomputes `Float64Array` vectors and norms on insert (snapshotting embeddings on insert and cloning returned embeddings so caller mutations cannot corrupt stored vectors), drops non-finite/`NaN` scores, truncates positive fractional limits (returning `[]` for `<= 0` or `NaN`), and ranks matches with bounded insertion for small top-K (`<= 64`) or a min-heap for larger limits.

```typescript
const results = await ctx.ai.retrieve({
  query: "How to configure authentication?",
});

for (const doc of results) {
  console.log(doc.content);      // Chunk text
  console.log(doc.source);       // Origin file
  console.log(doc.score);        // Relevance score (0-1)
  console.log(doc.metadata);     // Custom metadata
}
```

## Explainability

AI decisions are tracked for auditability:

```typescript
import { createExplainabilityTracker } from "@plumbus/core";

const tracker = createExplainabilityTracker({
  audit: ctx.audit,
  actor: "ai-runtime",
});
```

Each AI invocation records:
- What prompt was used
- What input was provided (with PII redaction)
- What output was produced
- Token usage and cost
- Which capability triggered it
- Timestamp and caller identity

`createExplainabilityTracker()` deep-snapshots recorded invocations (cycle-safe and tolerant of non-cloneable values) so mutating caller-owned objects after an AI call — including untouched subtrees shared by copy-on-write redaction — cannot alter recorded explainability entries.

## Security Controls

`generate`, `streamGenerate`, `extract`, and `classify` apply the same configured prompt-security policy before provider calls. Extract/classify expose their source as the `text` input field; classify labels remain application-owned vocabulary. Explainability stores the redacted input, not the original. Redaction is based on registered field classifications, including nested fields, not automatic detection of PII inside arbitrary free text: classify a `text` field for blanket protection or sanitize free text through an application capability before calling AI.

| Control | Description |
|---------|-------------|
| Entity field classification | Recursively scans prompt input keys against registered entity field names and classifications |
| Mode `redact` (default) | Replaces fields at/above `redactThreshold` with `[REDACTED]` and continues |
| Mode `block` | Aborts the AI call when fields at/above `warnThreshold` are detected |
| Auto-wiring | When `aiProviders.security` or single-provider `ai.security` is set, bootstraps pass registered entities to `buildAISecurityConfig()`. With decision providers registered, scanning defaults to redaction. |
| Model restriction | Prompts specify allowed models |
| Budget enforcement | Daily cost limits prevent runaway spending |

There is **no** separate `ai:generate` OAuth scope check in the AI runtime — access control for capabilities that call `ctx.ai.*` is enforced by each capability's `access` policy before the handler runs.

```
ctx.ai.generate() / generateWithUsage() / streamGenerate()
       │
       ▼
┌──────────────────┐
│ Field scan       │ ← Match input keys to entity field classifications
└──────┬───────────┘
       │
┌──────▼───────────┐
│ mode: redact     │ ← Replace at/above redactThreshold → continue
│ mode: block      │ ← Throw when at/above warnThreshold
└──────┬───────────┘
       │
       ▼
  Provider call
```

Configure via `aiProviders.security`, single-provider `ai.security`, or environment variables:

```bash
AI_SECURITY_MODE=redact          # or block
AI_SECURITY_WARN_THRESHOLD=sensitive
AI_SECURITY_REDACT_THRESHOLD=highly_sensitive
```

```typescript
aiProviders: {
  defaultProvider: "openai",
  providers: { /* ... */ },
  security: {
    mode: "redact",
    warnThreshold: "sensitive",
    redactThreshold: "highly_sensitive",
  },
},
```

Entity definitions are auto-populated from the entity registry at bootstrap. Use `buildAISecurityConfig()` when wiring a custom AI service.

## Testing AI

```typescript
import { mockAI, createTestContext } from "@plumbus/core/testing";

const ctx = createTestContext({
  ai: mockAI({
    generate: { department: "billing", urgency: "high", confidence: 0.95 },
  }),
});

// AI calls return mocked responses for the generate operation
const result = await ctx.ai.generate({
  prompt: "classifyTicket",
  input: { ticketText: "..." },
});
// → { department: "billing", urgency: "high", confidence: 0.95 }
```

`mockAI` keys responses by operation (`generate`, `extract`, `classify`, `retrieve`), not by prompt name.

Provider accounting rejects negative/nonfinite token usage and invalid budget estimates. Invalid monetary values become unknown cost rather than poisoning totals. `estimateModelCost()` returns undefined for models absent from the pricing catalog; legacy `calculateModelCost()` and generation results retain numeric zero, with results marked `costAvailable: false`; this is distinct from a free adapter's explicit zero. Anthropic stream accounting retains initial input/cache usage through the final output-token event. These checks establish numeric validity, not proof that a custom provider reports honest usage.

Billing/usage API fetches default to a 10-second timeout (`UsageClientConfig.timeoutMs` overrides it), so a stalled billing endpoint does not indefinitely block `syncCosts()`.

A stream that provides neither usage nor price records unknown cost, not zero. RAG `onEmbeddingCost` retains numeric `cost: 0` with `costAvailable: false` when the embedding adapter has no price; callbacks should preserve that distinction when recording a ledger row. Positive sub-microdollar catalog charges retain precision so repeated small paid calls do not appear free.

### Fixed pricing catalog

Prices and the Sol window are static data bundled with the package. GPT-5.6 Sol and its `gpt-5.6` alias (including supported dated names) use:

| Lookup time | Input / MTok | Cached input / MTok | Output / MTok |
| --- | --- | --- | --- |
| Before `2026-11-29` | $4 | $0.40 | $20 |
| At or after that UTC instant | $5 | $0.50 | $30 |

The same selection drives `findModelRate`, `allKnownModels`, cost estimates, and catalog-derived generation/streaming ledger entries. The decision happens when estimating cost; already-recorded ledger rows keep their original values. Long-context and cache-write multipliers apply to the selected rate. Free/local-provider behavior is unchanged.

[OpenAI's Sol documentation](https://developers.openai.com/api/docs/models/gpt-5.6-sol) offers promotional pricing **until November 30, 2026** (extended from an earlier "at least through November 21"), without naming a timezone. The November 29 cutoff is a plain date with no timezone (JavaScript reads it as midnight UTC) and is our accounting policy, not a claim about the provider's final billing cutoff. If the promotion is extended, the static fallback can overestimate cost until the bundled date is manually updated. There are no runtime fetches, polling jobs, or scheduled tasks; a process running across the cutoff switches on its next pricing lookup.

### Numeric cost compatibility

`calculateModelCost()` keeps its published `number` return type and legacy zero for an unknown model. Use `estimateModelCost()` when callers must distinguish missing pricing from explicit free usage. `generateWithUsage().cost` and `runToolLoop().aggregatedCost` also remain numeric; check `costAvailable` / `aggregatedCostAvailable` before treating those totals as fully priced. The RAG embedding-cost callback exposes `costAvailable` with its existing numeric `cost`. Custom ledgers should store null when availability is false. Framework accounting already uses the unknown-aware path internally, so numeric compatibility values never silently bypass its configured dollar budgets.

## Structured answers with native tools

For `generateWithUsage({ tools, outputValidation: 'prompt', ... })`, the prompt output schema also constrains a final answer. A `tool_calls` result bypasses answer validation. A final result is parsed and validated once, with failure usage recorded; malformed/truncated output is not retried automatically because retries could duplicate tool effects. Omitted validation or explicit `'none'` with tools retains raw `{ content }` behavior. Custom-agent Chat turns request prompt validation so server-only fields can be observed alongside spoken content. See [Chat tools](../chat/tool-calling.md).

The OpenAI adapter forwards the final schema alongside native tools using Chat Completions `response_format` or Responses `text.format`. See the [official Structured Outputs guide](https://developers.openai.com/api/docs/guides/structured-outputs). Tool-transport structured output remains mutually exclusive with caller tools.
