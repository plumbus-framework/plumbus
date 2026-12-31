# @plumbus/ai-bedrock

## Unreleased

- Blank model names use the adapter defaults for chat, streaming and embeddings.

## 0.3.3 — 2026-12-30

### Fixed

- Hoisted the `parsePricingFile` Zod rate schema to module scope (eliminating per-model schema allocation across large pricing files) and consume `parsed.data` directly while rejecting malformed entries (`null`, arrays, non-finite or negative rates).

## 0.3.2 — 2026-12-28

- Reports retries of the AWS SDK and its default embedding model, so it can be used with the hard AI spending limits of core 0.8.12.
- `ValidationException` and `AccessDeniedException` errors keep the original error as `cause`.

## 0.3.1 — 2026-12-11

Embedding throughput, pricing refresh, and stream cleanup fixes. No peer range changes.

### Fixed

- **Cohere 96-text embedding batching**, post-TTL pricing refresh failure cooldown, and unread stream cancellation on abort/early exit.

## 0.3.0 — Stabilization compatibility family

- Upgrade the framework test toolchain to **Vitest 5.0.4** and require Node 22.12+ on the 22.x line, Node 24.x, or Node 26+.

Requires the coordinated core 0.8 family. Follow the [stabilization upgrade guide](../../docs/upgrading-stabilization.md) and the installed `node_modules/@plumbus/core/instructions/stabilization.md`; update installed Plumbus packages together.

- Update Plumbus peers to `@plumbus/core` `0.8.x`. This minor line makes the compatibility change an explicit upgrade.
- Refresh package instructions and compatibility guidance for core 0.8 and agent wiring v21. Runtime APIs in this add-on are unchanged.

## 0.2.2 — 2026-10-08

### Added

- Prompt caching on Converse / ConverseStream (#63). When a request sets `cache` (core 0.7.9+ passes it from `ctx.ai`, `runToolLoop`, and `AI_PROMPT_CACHE`), the adapter appends `cachePoint` after the system text, at the end of `toolConfig.tools`, and on the last message when requested. Only Claude model ids get marks, with or without an inference-profile prefix (`us.`, `jp.`, `us-gov.`, …); a model ARN gets none. Claude 3 Haiku, Claude 3 Sonnet, Claude 3 Opus, and Claude 3.5 Sonnet `20240620` get no marks because Bedrock rejects `cachePoint` for them with a ValidationException, and neither does Claude 3.5 Sonnet v2 (`20241022`), whose explicit caching AWS lists as Preview; other model families get none either, so those requests still succeed.

### Compatibility

- Loads and runs on any core 0.7.x. The `cache` option is resolved inside this package, which imports nothing from `@plumbus/core` that 0.7.0 lacks. On cores before 0.7.9, `ctx.ai` never sets `cache`, so requests are unchanged. The peer range stays `0.7.x`.

## 0.2.1 — 2026-09-10

### Fixed

- Publish the corrected package README without the added “Release family” banner, using normal `latest` publication. Runtime behavior and peer dependencies are unchanged from 0.2.0.

## 0.2.0 — 2026-09-10

### Upgrade boundary

- This release is an explicit minor-line upgrade. Previous caret ranges exclude it; install the coordinated core 0.7.x family and follow the [migration checklist](../../docs/upgrading-security-release.md). Packages publish to npm’s default `latest` dist-tag.

### Agent instructions

- Updated packaged guidance for the security release and linked the core upgrade checklist. Refresh generated app instructions with `plumbus init --patch` (wiring v16).

### Security

- Validate base, cache, and global pricing-file rates as finite nonnegative values before accepting the file. Explicit zero rates remain supported.
- Runtime APIs are unchanged; Plumbus peers now require the new release family. Install core 0.7.0 for the accompanying framework budget/accounting fixes. [Migration guide](../../docs/upgrading-security-release.md).

## 0.1.0 — 2026-08-12 — initial release

### Added

- **`createBedrockAdapter`** — Amazon Bedrock Runtime adapter for Plumbus AI: Converse / ConverseStream chat, Titan embeddings via `InvokeModel`, multi-turn tool use.
- **Package-owned pricing** — **production:** mount `pricingFilePath` / `AI_BEDROCK_PRICING_FILE` keyed by Bedrock family ids. **Dev:** optional auto-download from AWS Price List (best-effort id extraction + limited generative display inference — **not** a hardcoded forever model catalog). Attaches `cost` on complete / stream `done` / embed (Bedrock APIs return tokens only).
- **Optional peer of `@plumbus/core` `0.6.x`** — **runtime floor ≥ 0.6.16** (provider slot, env discovery, adapter `cost` preference, agent wiring v13). Wire via env (`AI_BEDROCK_REGION`) or `createAIService({ providers: { bedrock } })`.
- **Structured outputs (opt-in)** — `structuredOutputs: 'native'` forwards `responseSchema` as Converse `outputConfig.textFormat`. Default `'off'` keeps core's validate-and-repair loop, since `outputConfig` support is model-dependent.
- **Embeddings** — Titan *and* Cohere request/response shapes (`embeddingInputType`, default `search_document`), with bounded parallelism (`embedConcurrency`, default 4) and input order preserved.
- **Pricing tiers** — regional cache read/write SKUs (`cacheReadPerMTok` / `cacheWritePerMTok`) and global inference-profile SKUs (`globalInputPerMTok` / `globalOutputPerMTok`) are parsed and honored; all optional and additive to pricing file `version: 1`.
- **Agent instructions** — `instructions/framework.md`, `instructions/pricing.md` (Price List URLs, curl, normalize, ConfigMap, troubleshooting), `instructions/README.md`.
- **Concept docs** — `docs/ai/bedrock.md` (Runtime vs Mantle, IAM, tools/streaming, pricing, production checklist).
- **Live smoke** — `examples/ai-bedrock-smoke` (Mantle OpenAI-compatible vs Runtime IAM/bearer).

### Notes

- ConverseStream sends the same `toolConfig` as Converse and accumulates partial tool-use JSON across content-block deltas.
- `toolChoice: 'none'` omits `toolConfig` (Bedrock has no true none); `'auto'` / unset omits just the `toolChoice` field, since support for it is model-dependent.
- A run of consecutive `tool` messages (parallel tool calls) is coalesced into a **single** Converse user turn carrying every `toolResult`, as the API requires.
- ConverseStream failures that arrive as stream **events** (`throttlingException`, `internalServerException`, `modelStreamErrorException`, `validationException`, `serviceUnavailableException`) emit a stream `error` event instead of a truncated `done`.
- Cache tokens are billed **additively**: Bedrock excludes `cacheReadInputTokens` / `cacheWriteInputTokens` from `inputTokens`, so they are added on top (approximate 0.1× read / 1.25× write multipliers) rather than carved out of it.
- Models with no known rate return **no `cost` field** (never `0`), so core falls back to `calculateModelCost` instead of recording unpriced spend as free.
- Pricing lookup falls back from `amazon.nova-lite-v1` to `amazon.nova-lite`, so both family-key shapes resolve. First-party Titan embedding rows are keyed from the `titanModel` offer attribute.
- Offer rows whose unit is not a token unit (`hour`, `image`, `1M TPM Hour`, …) are skipped rather than assumed to be per-1M-token prices, and the **lowest** standard-tier SKU wins so rates do not depend on JSON key order.
- `content_filtered` / `guardrail_intervened` map to `refusal` and `model_context_window_exceeded` to `length`, instead of falling through to `other`.
- `listModels` honors the `AIProviderAdapter` contract: warn once and return `[]` rather than throwing. Inference still fails loudly on a missing/invalid pricing file.
- Failed Price List downloads back off 5 minutes; TTL refreshes happen in the background while the previous rates keep serving.
- Do not confuse Bedrock **Runtime** (this package) with Bedrock **Mantle** (`createOpenAIAdapter` + Mantle base URL).
