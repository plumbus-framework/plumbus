# @plumbus/ai-bedrock

## 0.4.0-beta.4 — 2026-12-30 — stricter pricing files

Peer range unchanged. No migration.

- A pricing file with a broken entry (`null`, a list, a negative or infinite rate) is refused as a whole, with one schema check for all models.

## 0.4.0-beta.3 — 2026-12-28 — retries reported

Peer ranges unchanged. No migration.

- Reports retries of the AWS SDK and its default embedding model, so it can be used with the hard AI spending limits of core 0.9.0-beta.35.
- `ValidationException` and `AccessDeniedException` errors, and `error` events of a stream, keep the original error as `cause`.

## 0.4.0-beta.2 — 2026-12-14 — main 0.3.1 merge and streaming/schema caching

Peer ranges unchanged. No migration.

- **From main (0.3.1):** adapter and pricing memory/stability fixes.
- **Performance:** eliminated per-chunk tuple array allocations in `streamEventError` and `WeakMap`-cached serialized `responseSchema` JSON in `buildOutputConfig`.
## 0.4.0-beta.1 — 2026-11-20 — image input

- **Images in Converse:** `ProviderRequest.images` and image parts of user turns are sent as `{ image: { format: 'png' | 'jpeg' | 'webp', source: { bytes } } }` blocks before the turn's text (complete and stream). An image-only turn sends no placeholder text.
- Declares `capabilities.imageInput` and `imageInputLimits` `{ maxImages: 20, maxImageBytes: 3_750_000 }`, so core (0.9.0-beta.14+) refuses larger requests before calling Bedrock; older cores never send images.
- `estimateImageInputTokens` / exported `estimateBedrockImageTokens(image, modelId)`: Anthropic's rule for Claude model ids, width × height / 750 for other models, for core's pre-call budget estimate only. Ledger rows keep Converse's reported usage.
- Peer range unchanged (`@plumbus/core` `>=0.9.0-beta.0 <0.10.0`): the adapter uses only type imports for image input.

## 0.4.0-beta.0 — 2026-10-14 — core 0.9 beta family

### Upgrade boundary

- Beta prerelease of the coordinated core 0.9 family (core 0.9.x, UI 0.10.x, MCP 0.8.x, voice 0.7.x, other add-ons 0.4.x), published under the branch-named npm dist-tag `plumbus-next`. npm `latest` stays on the 0.8 stabilization family (core 0.8.1, UI 0.9.0, MCP 0.7.0, voice 0.6.0, auth 0.3.1, other add-ons 0.3.0).
- The 0.8 numbers went to that stable family on `main`, so the beta line moved up one minor: 0.4.0-beta.0 follows 0.3.0-beta.1 and contains everything in the previous betas plus the stable changes merged from `main` (stable 0.3.0). Install the whole beta family together and follow the [0.9 upgrade notes](../../docs/upgrading-core-0.9.md) and the [stabilization upgrade guide](../../docs/upgrading-stabilization.md).
- Plumbus peers are now `@plumbus/core` `>=0.9.0-beta.0 <0.10.0`; they stay prerelease-inclusive until the family goes stable.

### From the earlier betas

- Converse/ConverseStream prompt caching (from stable 0.2.2); a request its timeout ends fails with core's `ProviderAPIError` shape, `embed()` honours a per-call timeout and the caller's cancel signal, and unusable timeouts are refused with `AIInvalidRequestError` before anything is sent (0.3.0-beta.1). The timeout and cancellation fixes are not in stable 0.3.0.

### From main

- **Vitest 5.0.4** test toolchain and the Node floor `^22.12.0 || ^24.0.0 || >=26.0.0` (was `>=20.6.0`), with package instructions and compatibility guidance refreshed for core 0.8 and agent wiring v21 (stable 0.3.0).
- Runs on `@plumbus/core` 0.9.0-beta.0, which also carries the stable core 0.8.0 fixes (PLB-01..PLB-10: event delivery policy, Redis startup and claim/reclaim recovery, flow claim fencing, durable scheduler ticks and schedule definitions, retry deadlines and flow dead letters, durable job publication, configuration overrides and app config files) and core 0.8.1's background-loop fixes (scheduler poll, delayed-wake promoter).

## 0.3.1 — 2026-12-11

Embedding throughput, pricing refresh, and stream cleanup fixes. No peer range changes.

### Fixed

- **Cohere 96-text embedding batching**, post-TTL pricing refresh failure cooldown, and unread stream cancellation on abort/early exit.

## 0.3.0 — Stabilization compatibility family

- Upgrade the framework test toolchain to **Vitest 5.0.4** and require Node 22.12+ on the 22.x line, Node 24.x, or Node 26+.

Requires the coordinated core 0.8 family. Follow the [stabilization upgrade guide](../../docs/upgrading-stabilization.md) and the installed `node_modules/@plumbus/core/instructions/stabilization.md`; update installed Plumbus packages together.

- Update Plumbus peers to `@plumbus/core` `0.8.x`. This minor line makes the compatibility change an explicit upgrade.
- Refresh package instructions and compatibility guidance for core 0.8 and agent wiring v21. Runtime APIs in this add-on are unchanged.

## 0.3.0-beta.1 — 2026-10-12

### Added

- Carry Converse/ConverseStream prompt caching from stable 0.2.2 into the beta family, preserving native structured-output schemas and per-call deadlines. Use with core 0.8.0-beta.10.

### Fixed

- **A request its timeout ends is reported as a timeout.** When `requestTimeout`, or the request's own `timeout` (a prompt's `model.timeoutMs` or a call's `timeoutMs` in core), ended a Converse call, it failed with the AWS SDK's bare `AbortError: Request aborted`, the same as a caller's cancellation. It now fails with core's `ProviderAPIError` shape (`name: 'ProviderAPIError'`, `providerName: 'bedrock'`, `retryable: false`, `timeoutMs`), message `Bedrock request timed out after <ms> ms`, which core's `isProviderAPIError` recognises; a stream ends with an `error` event carrying that message, also when the timeout cuts it off after some deltas — whether the SDK's event stream then breaks or just ends, which could otherwise be reported as some other error or as a finished answer. A caller's abort is still rethrown as raised.
- **Embeddings honour a per-call timeout.** `embed()` gave every InvokeModel call the adapter's `requestTimeout`, ignoring the request, and a call it ended failed with a bare `AbortError`. `EmbeddingRequest.timeout` (core's RAG `ingest`/`retrieve` and `ctx.ai.retrieve` `timeoutMs`) now sets it, per InvokeModel call, and a call the timeout ends fails with the same `ProviderAPIError` shape as Converse (`Bedrock request timed out after <ms> ms`, `timeoutMs`), which core's `isProviderTimeoutError` recognises.
- **An unusable timeout is refused before anything is sent.** A `requestTimeout` or request `timeout` that was not a whole number of milliseconds from 1 to 2 147 483 647 went straight to `AbortSignal.timeout`, which threw a bare `RangeError` for `-1`, `1.5` or `NaN` (an `AI_BEDROCK_REQUEST_TIMEOUT` that is not a number), ended the request at once for `0`, and fired after 1 ms above the maximum. `complete()`, `stream()` and `embed()` now fail with core's `AIInvalidRequestError` (`reason: 'timeout_invalid'`) before loading pricing or calling Bedrock, as core's OpenAI and Anthropic adapters do.
- **Embeddings stop when the caller cancels.** `embed()` ignored the request's signal (core had none on `EmbeddingRequest`), so a cancelled `ctx.ai.retrieve` or RAG `ingest` kept every InvokeModel call running and sent the remaining texts. `embed()` now honours `EmbeddingRequest.signal` (core's new field): the calls in flight are aborted and fail as `complete()` does on a caller abort (the AWS SDK's `AbortError`, the caller's reason as its `cause`), no further text is sent once it fires between texts (rejecting with the caller's reason as raised), and an already-aborted signal rejects with its reason before pricing is loaded or Bedrock is called. Needs the `@plumbus/core` release that adds `EmbeddingRequest.signal`.

## 0.3.0-beta.0 — 2026-09-11 — core 0.8 beta family

### Upgrade boundary

- Beta prerelease of the coordinated core 0.8 family (core 0.8.x, UI 0.9.x, MCP 0.7.x, voice 0.6.x, other add-ons 0.3.x), published under the branch-named npm dist-tag `plumbus-next` (`latest` stays on the 0.7 family). Previous caret ranges exclude it; install the whole family together and follow the [0.8 upgrade notes](../../docs/upgrading-core-0.9.md). Internal peers use prerelease-inclusive ranges (for example `>=0.8.0-beta.0 <0.9.0`) until the family goes stable.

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
