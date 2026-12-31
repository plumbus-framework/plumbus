# Changelog

## Unreleased

- Partial synthesis settings preserve the configured model and voice when a direct utterance omits tone settings.

## 0.3.3 — 2026-12-30

### Fixed

- Declares `usageIsCumulative`, so `@plumbus/voice` charges each turn only its own usage.

## 0.3.2 — 2026-12-11

Memory-safety and connection lifecycle fixes. No peer range changes.

### Fixed

- **Whisper STT buffer bounds.** Added `maxAudioBytes` cap (default 25 MiB) and cleared buffered audio chunks on flush/close.
- **Realtime STT connect race & TTS teardown.** Added connect generation guards to close superseded sockets and cancelled unread TTS response streams on abort.

## 0.3.1 — 2026-11-02

- Use the core error subpath to avoid loading CLI/governance tooling for provider errors. See [worker footprint](../../docs/voice/worker-footprint.md).

## 0.3.0 — Stabilization compatibility family

- Upgrade the framework test toolchain to **Vitest 5.0.4** and require Node 22.12+ on the 22.x line, Node 24.x, or Node 26+.

Requires the coordinated core 0.8 family. Follow the [stabilization upgrade guide](../../docs/upgrading-stabilization.md) and the installed `node_modules/@plumbus/core/instructions/stabilization.md`; update installed Plumbus packages together.

- Update Plumbus peers to `@plumbus/core` `0.8.x`, `@plumbus/voice` `0.6.x`. This minor line makes the compatibility change an explicit upgrade.
- Refresh package instructions and compatibility guidance for core 0.8 and agent wiring v21. Runtime APIs in this add-on are unchanged.

## 0.2.1 — 2026-09-10

### Fixed

- Publish the corrected package README without the added “Release family” banner, using normal `latest` publication. Runtime behavior and peer dependencies are unchanged from 0.2.0.

## 0.2.0 — 2026-09-10

### Upgrade boundary

- Join the coordinated core 0.7.x release family with updated Plumbus peer dependencies. This is a new minor line so legacy caret updates cannot silently select it. Runtime APIs in this package are unchanged.
- Update all installed Plumbus packages together; packages publish to npm’s default `latest` dist-tag. Read the [security release migration checklist](../../docs/upgrading-security-release.md) and run `plumbus init --patch` for agent wiring v16.

## 0.1.3

### Changed

- Realtime streaming STT now uses the official SDK client (`OpenAIRealtimeWS` from `openai/realtime/ws`) instead of a hand-rolled WebSocket.
- Connection URL model defaults to `gpt-realtime` (override with `stt.options.realtimeConnectionModel`); transcription model remains `stt.model` (default `gpt-realtime-whisper`).
- Custom Realtime bases: credential `baseUrl` / `OPENAI_BASE_URL` (HTTP or `ws`/`wss`) are normalized to HTTP(S) for the SDK, which upgrades to `wss`.
- Depends on `ws` (OpenAI Realtime peer) so the Node Realtime client works at runtime.

## 0.1.2

### Changed

- Whisper STT and OpenAI TTS now call the official [`openai`](https://www.npmjs.com/package/openai) SDK (`audio.transcriptions` / `audio.speech`) instead of hand-rolled `fetch`.
- Custom / third-party OpenAI-compatible endpoints still work via credential `baseUrl` / `OPENAI_BASE_URL` (passed as SDK `baseURL`).
- Apps must **not** import `openai` directly — this package owns the SDK boundary (same pattern as `@deepdub/node` / `@soniox/node`).

## 0.1.1

### Fixed

- Attach `OPENAI_VOICE_PRICING` rows on Whisper / Realtime / TTS registrations so `createProviderRegistry()` seeds ledger USD.

## 0.1.0

### Added

- Initial extraction of OpenAI Whisper STT, OpenAI Realtime STT, and OpenAI TTS providers from `@plumbus/voice` 0.3.0.
- Exports: `OPENAI_WHISPER_STT_REGISTRATION`, `OPENAI_REALTIME_STT_REGISTRATION`, `OPENAI_TTS_REGISTRATION` (register via `*_REGISTRATION` passed to `createProviderRegistry()`).
- Required env / credentials: `OPENAI_API_KEY` (`apiKey`); optional `OPENAI_BASE_URL`.
