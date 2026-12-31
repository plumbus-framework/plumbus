# Changelog

## 0.3.3 — 2026-12-30

### Performance & Hardening

- Replace the 64-level nested Zod JSON union with a single-pass strict JSON validator and cloner across `DecisionJsonSchema`, request validation, score legend parsing, and the shared HTTP transport, preserving caller/hook/adapter isolation and mutable request snapshots.
- Replace the regex-based response duplicate-key scanner in `DecisionJsonTextSchema` with a single-pass character-code scanner.
- Cache the `DecisionRegistry` built from unchanged frozen `defineDecision()` entries in `runDecision()`.
- Import `PlumbusError` from `@plumbus/core/errors` in `DecisionProviderError`.

## 0.3.2 — 2026-12-28

- `DecisionRequest.onRetry` is awaited before the HTTP transport sends a request again, and `DecisionProviderAdapter.reportsRetries` says that an adapter does so. Core 0.8.12 needs both to count every attempt against hard AI spending limits.

## 0.3.1 — 2026-12-11

Hot-path validation allocation fix. No peer range changes.

### Fixed

- **Hoisted failure-metadata Zod schemas** to module scope to avoid reconstructing validators on every decision call.

## 0.3.0 — Stabilization compatibility family

- Upgrade the framework test toolchain to **Vitest 5.0.4** and require Node 22.12+ on the 22.x line, Node 24.x, or Node 26+.

Requires the coordinated core 0.8 family. Follow the [stabilization upgrade guide](../../docs/upgrading-stabilization.md) and the installed `node_modules/@plumbus/core/instructions/stabilization.md`; update installed Plumbus packages together.

- Update Plumbus peers to `@plumbus/core` `0.8.x`. This minor line makes the compatibility change an explicit upgrade.
- Refresh package instructions and compatibility guidance for core 0.8 and agent wiring v21. Runtime APIs in this add-on are unchanged.

## 0.2.3 — 2026-10-08

- `createDecisionHttpTransport(provider, config, { path })` accepts an optional endpoint path appended to `baseUrl` (default `systemone`). Paths are relative segments of letters, digits, `_` and `-`; anything else is a configuration error. Used by `@plumbus/ai-decision-openai` for `POST /v1/decisions`. Existing adapters are unchanged.
- An adapter can declare `rounding`, the decimal step (at most 0.01) its probabilities and scores are rounded to. The runtime passes it to `validateDecisionResult()` / `parseDecisionResponse()` (new optional `{ rounding }` argument), which then accept a distribution sum, a chosen option's gap to the top option, and a score's gap to its distribution that are within that rounding. The sum allowance grows with the option count only up to ten options. Structural checks are unchanged. An invalid `rounding` is a configuration error before dispatch. Without it, validation is exactly as before (four decimal places, as Laya rounds), so TypeSafe and Laya are unaffected. `@plumbus/ai-decision-openai` declares 0.01.
- `DecisionProviderError` has an optional `refusedQuestions` field that lists the question keys a provider declined to answer. Refusals keep `kind: 'invalid_response'`, so existing error handling and core 0.7.x keep working.
- The README and instructions index list the three provider packages, including the new `@plumbus/ai-decision-openai`; `instructions/framework.md` documents the endpoint path, `rounding`, and `refusedQuestions`.
- The README uses the standard Plumbus package format (badges, Why?, What you get, When to use this vs alternatives, Status, Key gotchas, Links), keeping all of its earlier content.

## 0.2.2 — 2026-09-23

- Document core 0.7.4+ classification with per-call provider/model and probability threshold. Link the packaged classification recipe from agent instructions and correct stale package-only guidance. Core peer compatibility remains `0.7.x`.

- Harden decision dispatch against mutable provider identity/questions, broken error metadata accessors, inconsistent selector normalization, hidden discovered definitions, and oversized requests before provider work.

- Add named frozen decision contracts, a registry, normalized-result validation, and the shared runtime used by core 0.7.3 for security, budgets, cancellation, and cost recording. Publish a dependency-free type entry for core compilation.
- Document native core registration and cost recording; existing core peer ranges remain unchanged.

## 0.2.0 — 2026-09-23

- Initial shared package for typed choices, ordinal scores, and probabilities, with inferred answer types and runtime request/response validation.
- Validate bounded JSON, UTF-8, duplicate keys, score rubrics, and probability distributions. Preserve known model/usage metadata on answer-validation errors.
- Provide structured errors and HTTP transport with bounded responses, deadlines, cancellation, retry hints, and cleanup. Redirects are disabled to protect credentials.
- Ship offline contract/transport tests and consumer agent instructions. Requires core `0.7.x`; provider packages install this dependency transitively.
- This is package-only support. Core `ctx.ai.decide()`, provider registration, automatic budgets/auditing, and agent discovery remain deferred.
