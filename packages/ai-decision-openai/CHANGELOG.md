# Changelog

## 0.3.2 — 2026-12-30

### Performance

- Hoist adapter configuration validation to a module-scoped Zod schema and validate response envelopes in a single pass with module-scoped Zod schemas, falling back to lightweight metadata parsing only on envelope validation failures so billing attribution (`model`, `usage`, `cost`) is preserved on errors.

## 0.3.1 — 2026-12-28

- Reports retries, so it can be used with the hard AI spending limits of core 0.8.12.

## 0.3.0 — Stabilization compatibility family

- Upgrade the framework test toolchain to **Vitest 5.0.4** and require Node 22.12+ on the 22.x line, Node 24.x, or Node 26+.

Requires the coordinated core 0.8 family. Follow the [stabilization upgrade guide](../../docs/upgrading-stabilization.md) and the installed `node_modules/@plumbus/core/instructions/stabilization.md`; update installed Plumbus packages together.

- Update Plumbus peers to `@plumbus/core` `0.8.x`. This minor line makes the compatibility change an explicit upgrade.
- Update the shared `@plumbus/ai-decision` dependency to `~0.3.0` in the published package.
- Refresh package instructions and compatibility guidance for core 0.8 and agent wiring v21. Runtime APIs in this add-on are unchanged.

## 0.2.0 — 2026-10-08

- Initial optional OpenAI Decisions API (`POST /v1/decisions`) adapter for typed choices, scores, and probabilities (#72), using `@plumbus/ai-decision` 0.2.3 contracts, validation, and the shared bounded HTTP transport. No OpenAI SDK dependency. OpenAI's Decisions API is in public beta; the adapter follows its documentation as of 2026-10-08 and may need a patch if the API changes at general availability.
- The adapter's provider name is `openai-decisions`, so its cost rows are distinct from rows of the `openai` text provider.
- Map `probability` questions to `predicate`, `choice` criteria to `choices`, and `score` criteria to ordered `levels`. Each Plumbus question key becomes the OpenAI question `name`. Answers are matched by name, and score levels are checked against the requested labels and indices.
- Accept two-decimal rounding in OpenAI's numbers: distributions that sum to 1 only within rounding, a chosen option that is within rounding of the top option, and a score that matches its distribution only within rounding. Options and levels that OpenAI leaves out count as probability 0. The chosen option is never changed. Unknown, repeated, or mistyped answers, options, and levels, probabilities outside [0, 1], and sums far from 1 still fail.
- A `refusal` answer fails the whole call with `invalid_response` and sets `error.refusedQuestions` to the refused question keys. Refusals and malformed answers keep the billed model, usage, and known cost, so core records the failed call.
- Price the actual response model with the bundled `gpt-6-luna` input rate ($0.10 / 1M tokens, verified 2026-10-08), doubled above 272K input tokens as OpenAI bills long prompts, or with configured `inputRates`, which are applied flat. Dated snapshots inherit their alias rate; unknown models return `cost: null`. Regional processing is not modeled.
- Ship offline adapter tests, consumer agent instructions (`instructions/`), and a one-request live smoke script (`scripts/smoke.mjs`, a repository tool that is not in the npm package).
- Requires core `0.7.x`; `ctx.ai.decide()` needs core 0.7.3+, `ctx.ai.classify({ provider })` needs 0.7.4+, and agent wiring v19 (core 0.7.9) links these instructions. Core checks results again with its own `@plumbus/ai-decision`, which must be 0.2.3+ for OpenAI's rounding: use core 0.7.9, or on core 0.7.3–0.7.8 run `pnpm dedupe` and check that `pnpm why @plumbus/ai-decision` lists one copy.
