# Changelog


## 0.4.0-beta.3 — 2026-12-30 — reused connections

Peer ranges unchanged. No migration. Update together with `@plumbus/voice` 0.7.0-beta.5.

- **Fixed:** declares `usageIsCumulative`, so `@plumbus/voice` 0.7.0-beta.5 charges each turn only its own usage.
- **WebSocket mode reuses up to two connections** for sentences with the same voice and tone (`idleTimeoutMs`, 90 seconds by default). `lookahead: true` prepares the next sentence while one is playing; it is off by default because an interrupted sentence may be billed.
- **Fixed:** frames without an event name are read, and connecting (15 s) and waiting for a frame (30 s) have time limits.

## 0.4.0-beta.2 — 2026-12-14 — main 0.3.2 merge

Peer ranges unchanged. No migration.

- **From main (0.3.2):** picks up TTS lifecycle and Tier 2 memory/GC fixes merged from `main`.
## 0.4.0-beta.1 — 2026-11-02

- Picks up the stable changes merged from `main` below. Plumbus peers are unchanged.

### From main (stable 0.3.1)

- Use the core error subpath to avoid loading CLI/governance tooling for provider errors. See [worker footprint](../../docs/voice/worker-footprint.md).

## 0.4.0-beta.0 — 2026-10-14 — core 0.9 beta family

### Upgrade boundary

- Beta prerelease of the coordinated core 0.9 family (core 0.9.x, UI 0.10.x, MCP 0.8.x, voice 0.7.x, other add-ons 0.4.x), published under the branch-named npm dist-tag `plumbus-next`. npm `latest` stays on the 0.8 stabilization family (core 0.8.1, UI 0.9.0, MCP 0.7.0, voice 0.6.0, auth 0.3.1, other add-ons 0.3.0).
- The 0.8 numbers went to that stable family on `main`, so the beta line moved up one minor: 0.4.0-beta.0 follows 0.3.0-beta.0 and contains everything in the previous betas plus the stable changes merged from `main` (stable 0.3.0). Install the whole beta family together and follow the [0.9 upgrade notes](../../docs/upgrading-core-0.9.md) and the [stabilization upgrade guide](../../docs/upgrading-stabilization.md).
- Plumbus peers are now `@plumbus/core` `>=0.9.0-beta.0 <0.10.0`, `@plumbus/voice` `>=0.7.0-beta.0 <0.8.0`; they stay prerelease-inclusive until the family goes stable.

### From main

- **Vitest 5.0.4** test toolchain and the Node floor `^22.12.0 || ^24.0.0 || >=26.0.0` (was `>=20.6.0`), with package instructions and compatibility guidance refreshed for core 0.8 and agent wiring v21 (stable 0.3.0).
- Runs on `@plumbus/core` 0.9.0-beta.0, which also carries the stable core 0.8.0 fixes (PLB-01..PLB-10: event delivery policy, Redis startup and claim/reclaim recovery, flow claim fencing, durable scheduler ticks and schedule definitions, retry deadlines and flow dead letters, durable job publication, configuration overrides and app config files) and core 0.8.1's background-loop fixes (scheduler poll, delayed-wake promoter).

## 0.3.2 — 2026-12-11

Stream and socket teardown improvements. No peer range changes.

### Fixed

- **Cancelled unread TTS response streams** on abort/error and cleaned up WebSocket listeners and timers on disconnect.

## 0.3.1 — 2026-11-02

- Use the core error subpath to avoid loading CLI/governance tooling for provider errors. See [worker footprint](../../docs/voice/worker-footprint.md).

## 0.3.0 — Stabilization compatibility family

- Upgrade the framework test toolchain to **Vitest 5.0.4** and require Node 22.12+ on the 22.x line, Node 24.x, or Node 26+.

Requires the coordinated core 0.8 family. Follow the [stabilization upgrade guide](../../docs/upgrading-stabilization.md) and the installed `node_modules/@plumbus/core/instructions/stabilization.md`; update installed Plumbus packages together.

- Update Plumbus peers to `@plumbus/core` `0.8.x`, `@plumbus/voice` `0.6.x`. This minor line makes the compatibility change an explicit upgrade.
- Refresh package instructions and compatibility guidance for core 0.8 and agent wiring v21. Runtime APIs in this add-on are unchanged.

## 0.3.0-beta.0 — 2026-09-11 — core 0.8 beta family

### Upgrade boundary

- Beta prerelease of the coordinated core 0.8 family (core 0.8.x, UI 0.9.x, MCP 0.7.x, voice 0.6.x, other add-ons 0.3.x), published under the branch-named npm dist-tag `plumbus-next` (`latest` stays on the 0.7 family). Previous caret ranges exclude it; install the whole family together and follow the [0.8 upgrade notes](../../docs/upgrading-core-0.9.md). Internal peers use prerelease-inclusive ranges (for example `>=0.8.0-beta.0 <0.9.0`) until the family goes stable.

## 0.2.1 — 2026-09-10

### Fixed

- Publish the corrected package README without the added “Release family” banner, using normal `latest` publication. Runtime behavior and peer dependencies are unchanged from 0.2.0.

## 0.2.0 — 2026-09-10

### Upgrade boundary

- Join the coordinated core 0.7.x release family with updated Plumbus peer dependencies. This is a new minor line so legacy caret updates cannot silently select it. Runtime APIs in this package are unchanged.
- Update all installed Plumbus packages together; packages publish to npm’s default `latest` dist-tag. Read the [security release migration checklist](../../docs/upgrading-security-release.md) and run `plumbus init --patch` for agent wiring v16.

## 0.1.1

### Fixed

- Attach `MINIMAX_VOICE_PRICING` on `MINIMAX_TTS_REGISTRATION.pricing` for ledger USD via `createProviderRegistry()`.
- Surface MiniMax API errors from `base_resp.status_code` (HTTP SSE, WebSocket, and `get_voice`) instead of treating HTTP 200 as success.
- Honor WebSocket `task_failed` and `is_final` termination signals.
- Include `voice_generation` voices from `POST /v1/get_voice` (`voice_type: all`) in `listVoices`.
- Play only HTTP SSE chunks with `data.status === 1` (skip status-2 aggregated/metadata audio).
- Prefer MiniMax `extra_info.usage_characters` for cost quantity when the final chunk provides it.
- Include `trace_id` in MiniMax `PlumbusError` metadata when present.
- Reject unsupported streaming `wav` audio format up front.
- Append optional `GroupId` query param from `credentials.options.groupId` / `MINIMAX_GROUP_ID`.
- Parse HTTP SSE with `eventsource-parser` (spec-complete framing; incomplete trailing frames without a blank line are dropped).
- Map MiniMax `base_resp.status_code` to `Unauthorized` / `Validation` / rate-limit metadata (`category`).
- Validate streaming `format`, `sampleRate`, `channel`, and mp3 `bitrate` against MiniMax enums before request.
- Passthrough optional `tts.options.textNormalization`, `forceCbr`, and `voiceModify` (`pitch` / `intensity` / `timbre` / `soundEffects`).

## 0.1.0

### Added

- Initial extraction of the MiniMax TTS provider from `@plumbus/voice` 0.3.0.
- Export: `MINIMAX_TTS_REGISTRATION` (register via `*_REGISTRATION` passed to `createProviderRegistry()`).
- Required env / credentials: `MINIMAX_API_KEY` (`apiKey`); optional `baseUrl` (default `https://api.minimax.io`).

### Fixed

- Warmth maps to integer MiniMax pitch semitones (`low→-2`, `medium→0`, `high→2`); pitch is clamped/rounded to `[-12, 12]`.
- `whisper` / `fluent` emotions are only sent for `speech-2.6-*` models; speech-2.8 drops them.
- `listVoices` uses `POST /v1/get_voice` with `{ "voice_type": "all" }` and concatenates `system_voice` + `voice_cloning` (maps `voice_name` → `displayName`).
- Default `audio_setting` is mono `pcm` at 16 kHz (matches `@plumbus/voice` PCM pipeline / `pcm16-16k`); bitrate is omitted unless `format` is `mp3`.
