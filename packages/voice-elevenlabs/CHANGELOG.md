# Changelog

## 0.3.3 — 2026-12-30

### Fixed

- Declares `usageIsCumulative`, so `@plumbus/voice` charges each turn only its own usage.

## 0.3.2 — 2026-12-11

Stream teardown improvements. No peer range changes.

### Fixed

- **Cancelled unread ElevenLabs TTS response streams** on abort/early exit and reduced per-chunk allocations.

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

## 0.1.1

### Fixed

- Attach `ELEVENLABS_VOICE_PRICING` on `ELEVENLABS_TTS_REGISTRATION.pricing` for ledger USD via `createProviderRegistry()`.

## 0.1.0

### Added

- Initial extraction of the ElevenLabs TTS provider from `@plumbus/voice` 0.3.0.
- Export: `ELEVENLABS_TTS_REGISTRATION` (register via `*_REGISTRATION` passed to `createProviderRegistry()`).
- Official SDK integration via `@elevenlabs/elevenlabs-js` (`client.textToSpeech.stream()` for both flash and v3).
- Injectable `credentials.options.elevenLabsClientFactory` for tests and custom clients (lazy SDK import when unset).
- Required env / credentials: `ELEVENLABS_API_KEY` (`apiKey`).

### Changed

- Flash and v3 synthesis both use the SDK streaming API; the hand-rolled WebSocket flash path is removed.
- Catalog descriptor reports `streaming: true` for all ElevenLabs models (including `eleven_v3`).

### Removed

- `chunkLengthSchedule` voice option support (no SDK equivalent on `textToSpeech.stream()`).
- Direct `fetch` / WebSocket wire helpers for ElevenLabs TTS.
