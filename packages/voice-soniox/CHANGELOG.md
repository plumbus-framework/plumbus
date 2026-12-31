# Changelog


## 0.4.0-beta.5 — 2026-12-30 — usage is charged once

Peer ranges unchanged. No migration. Update together with `@plumbus/voice` 0.7.0-beta.5.

- **Fixed:** declares `usageIsCumulative`, so `@plumbus/voice` 0.7.0-beta.5 charges each turn only its own usage.

## 0.4.0-beta.4 — 2026-12-14 — streaming multipart file uploads

Peer ranges unchanged. No migration.

- **Streaming `upload()` for `AsyncIterable<Uint8Array>`:** streams async-iterable audio/video inputs directly to `/v1/files` as a `ReadableStream` `multipart/form-data` request body (`duplex: 'half'`) with exact `Content-Length` and chunk-level size enforcement instead of buffering the full file in heap memory. The first chunk is still pulled and validated before opening the HTTP request so blocked, empty, or oversized streams fail before sending.

## 0.4.0-beta.3 — 2026-12-14 — main 0.3.2 merge and file-transcription performance pass

Peer ranges unchanged. No migration.

- **From main (0.3.2):** picks up STT lifecycle/cleanup fixes merged from `main`.
- **Performance:** zero-copy `Uint8Array` fast path in `upload()`, single abort listener registration per async stream, hoisted Zod schemas, `Content-Length` fast-reject and single-chunk zero-copy in `boundedFetch`, single-pass transcript byte-checking & projection, hoisted timestamp parsing, and raw pre-filtering on reconciliation pagination rows.
## 0.4.0-beta.2 — 2026-11-01

- **Rate limits.** A Soniox 429 starts a cooldown for that endpoint and API key (its `Retry-After`, else 10 s), shared by every call in the process that uses both; other keys are not paused. Requests made while it runs are answered 429 locally, without reaching Soniox. The `rate_limit` refusal now carries `retryAfterMs` in its metadata. Nothing is re-sent inside a call: the SDK's request timeout keeps running during a wait, so come back after `retryAfterMs`. Core peer `>=0.9.0-beta.7 <0.10.0`.
- Imports core through `@plumbus/core/sdk`, so a voice worker that loads this package does not load core's CLI and governance modules.
- **From main (stable 0.3.1):** Use the core error subpath to avoid loading CLI/governance tooling for provider errors. See [worker footprint](../../docs/voice/worker-footprint.md).

## 0.4.0-beta.1 — 2026-10-26

- **zod 4.** `z.ZodType<T, unknown>` (zod 4's two-argument form). Core peer `>=0.9.0-beta.6 <0.10.0`.

## 0.4.0-beta.0 — 2026-10-14 — core 0.9 beta family

### Upgrade boundary

- Beta prerelease of the coordinated core 0.9 family (core 0.9.x, UI 0.10.x, MCP 0.8.x, voice 0.7.x, other add-ons 0.4.x), published under the branch-named npm dist-tag `plumbus-next`. npm `latest` stays on the 0.8 stabilization family (core 0.8.1, UI 0.9.0, MCP 0.7.0, voice 0.6.0, auth 0.3.1, other add-ons 0.3.0).
- The 0.8 numbers went to that stable family on `main`, so the beta line moved up one minor: 0.4.0-beta.0 follows 0.3.0-beta.1 and contains everything in the previous betas plus the stable changes merged from `main` (stable 0.3.0). Install the whole beta family together and follow the [0.9 upgrade notes](../../docs/upgrading-core-0.9.md) and the [stabilization upgrade guide](../../docs/upgrading-stabilization.md).
- Plumbus peers are now `@plumbus/core` `>=0.9.0-beta.0 <0.10.0`, `@plumbus/voice` `>=0.7.0-beta.0 <0.8.0`; they stay prerelease-inclusive until the family goes stable.

### Added

- Add `SONIOX_FILE_TRANSCRIPTION_REGISTRATION` through the official SDK, explicit regional endpoints, bounded input/output and pagination, opaque references, uncertain POST reconciliation, actual usage-log tokens and safe processing-delete recovery. Realtime STT/TTS are unchanged.
- Needs `@plumbus/voice` 0.7.0-beta.0 for the file-transcription contracts. See [file transcription](../../docs/voice/file-transcription.md).

### From the earlier betas

- Per-session recognition context and streaming/SDK failures reported through the STT error callback (0.3.0-beta.1, from stable 0.2.2).

### From main

- **Vitest 5.0.4** test toolchain and the Node floor `^22.12.0 || ^24.0.0 || >=26.0.0` (was `>=20.6.0`), with package instructions and compatibility guidance refreshed for core 0.8 and agent wiring v21 (stable 0.3.0).
- Runs on `@plumbus/core` 0.9.0-beta.0, which also carries the stable core 0.8.0 fixes (PLB-01..PLB-10: event delivery policy, Redis startup and claim/reclaim recovery, flow claim fencing, durable scheduler ticks and schedule definitions, retry deadlines and flow dead letters, durable job publication, configuration overrides and app config files) and core 0.8.1's background-loop fixes (scheduler poll, delayed-wake promoter).

## 0.3.2 — 2026-12-11

Connection lifecycle and buffer safety fixes. No peer range changes.

### Fixed

- **Connect generation guards & transcript cap.** Closed superseded WebSockets during concurrent connect/disconnect races, capped accumulated final transcript buffers, and cancelled unread TTS streams on abort.

## 0.3.1 — 2026-11-02

- Use the core error subpath to avoid loading CLI/governance tooling for provider errors. See [worker footprint](../../docs/voice/worker-footprint.md).

## 0.3.0 — Stabilization compatibility family

- Upgrade the framework test toolchain to **Vitest 5.0.4** and require Node 22.12+ on the 22.x line, Node 24.x, or Node 26+.

Requires the coordinated core 0.8 family. Follow the [stabilization upgrade guide](../../docs/upgrading-stabilization.md) and the installed `node_modules/@plumbus/core/instructions/stabilization.md`; update installed Plumbus packages together.

- Update Plumbus peers to `@plumbus/core` `0.8.x`, `@plumbus/voice` `0.6.x`. This minor line makes the compatibility change an explicit upgrade.
- Refresh package instructions and compatibility guidance for core 0.8 and agent wiring v21. Runtime APIs in this add-on are unchanged.

## 0.3.0-beta.1 — 2026-09-23

Carries 0.2.2 from `main` into the beta family.

- Forward per-session recognition context (general, terms, text), replacing static hints without modifying recognized words.
- Report streaming connection and SDK failures through the STT error callback; a rejected connection can be retried and callbacks from an obsolete session are ignored. Server-resolved recognition context and runtime error recovery need `@plumbus/voice` 0.6.0-beta.1; static hints keep working.

## 0.3.0-beta.0 — 2026-09-11 — core 0.8 beta family

### Upgrade boundary

- Beta prerelease of the coordinated core 0.8 family (core 0.8.x, UI 0.9.x, MCP 0.7.x, voice 0.6.x, other add-ons 0.3.x), published under the branch-named npm dist-tag `plumbus-next` (`latest` stays on the 0.7 family). Previous caret ranges exclude it; install the whole family together and follow the [0.8 upgrade notes](../../docs/upgrading-core-0.9.md). Internal peers use prerelease-inclusive ranges (for example `>=0.8.0-beta.0 <0.9.0`) until the family goes stable.

## 0.2.2 — 2026-09-23

- Forward per-session recognition general/terms/text context, replacing static hints without modifying recognized words.

- Report streaming connection/SDK failures through the STT error callback; allow retry after a rejected connection and ignore obsolete session callbacks.
- Use `@plumbus/voice@0.5.2` for server-resolved recognition context and runtime error recovery. Existing static hints remain supported.

## 0.2.1 — 2026-09-10

### Fixed

- Publish the corrected package README without the added “Release family” banner, using normal `latest` publication. Runtime behavior and peer dependencies are unchanged from 0.2.0.

## 0.2.0 — 2026-09-10

### Upgrade boundary

- Join the coordinated core 0.7.x release family with updated Plumbus peer dependencies. This is a new minor line so legacy caret updates cannot silently select it. Runtime APIs in this package are unchanged.
- Update all installed Plumbus packages together; packages publish to npm’s default `latest` dist-tag. Read the [security release migration checklist](../../docs/upgrading-security-release.md) and run `plumbus init --patch` for agent wiring v16.

## 0.1.4

### Fixed

- **Real-time STT rate corrected to the vendor list price: $0.12/hour** (`0.12/3600` per second, was $0.60/hour). Soniox pricing page (2026): $2.00 per 1M input audio tokens ≈ $0.12/hour for real-time streaming. TTS row unchanged (~$0.70/hour of generated speech, matching the vendor's equivalence).

## 0.1.3

### Added

- **`language_hints_strict`** — sent to Soniox automatically when exactly one language is hinted (the vendor's top documented accuracy recommendation: single-language restriction beats hints alone). Apps can override either way with `stt.options.languageHintsStrict`. Combined with the per-session language narrowing in the LiveKit worker, single-language sessions now run fully restricted.

## 0.1.2

### Added

- Persisted voice cloning on `SONIOX_TTS_REGISTRATION.clone` (`client.tts.voices.*`, `waitUntilReady` / `recompute`).

### Changed

- Dependency `@soniox/node` bumped to `^2.2.0` (required for `tts.voices`).

## 0.1.1

### Added

- `SONIOX_TTS_REGISTRATION` for `tts.provider: 'soniox'` via `@soniox/node` `client.tts.generateStream()` (default `pcm_s16le` @ 16 kHz).
- `SONIOX_TTS_DESCRIPTOR` / `SONIOX_TTS_MODELS` / `SONIOX_TTS_VOICES` catalog surfaces.
- TTS pricing row `soniox-tts` on `SONIOX_VOICE_PRICING` (STT row unchanged under `soniox-stt`). Approximate character estimate of Soniox’s token billing (~$0.70/hr speech), not exact tokens.
- Gated live smoke (`VOICE_LIVE_TEST=1`) for Soniox TTS.

### Fixed

- Attach `SONIOX_VOICE_PRICING` on `SONIOX_STT_REGISTRATION.pricing` and populate `SONIOX_STT_MODELS` with `costModelKey: 'soniox-stt'` so `createProviderRegistry()` seeds ledger USD (no more `$0` rows with real audio seconds).
- Forward `AbortSignal` from `synthesizeStream` into SDK `generateStream({ signal })` for barge-in cancellation.

### Changed

- `SONIOX_VOICE_PRICING` is now a `Record` of STT + TTS rows (was a single STT entry). STT registration reads `SONIOX_VOICE_PRICING['soniox-stt']`.

## 0.1.0

### Added

- Initial extraction of the Soniox STT provider from `@plumbus/voice` 0.3.0.
- Export: `SONIOX_STT_REGISTRATION` (register via `*_REGISTRATION` passed to `createProviderRegistry()`).
- Required env / credentials: `SONIOX_API_KEY` (`apiKey`).
