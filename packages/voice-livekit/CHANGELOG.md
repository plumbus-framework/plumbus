# Changelog

## Unreleased

- Session tokens carry the server-supplied identity and session ID. Use PCM output for OpenAI and ElevenLabs playback.

## 0.3.3 — 2026-12-30

### Performance

- Wrap inbound LiveKit `AudioFrame.data` with zero-copy `Uint8Array` views in `forwardRemoteAudio` and `LiveKitTransportProvider`, eliminating per-frame `ArrayBuffer.slice` copies (views share the frame buffer and are non-transferable via `structuredClone(..., { transfer })`).
- Cache parsed output PCM format once per LiveKit room transport instead of reparsing on every published audio block.
- Fuse float32 clamping, `NaN`-to-`0` normalization, resampling, and PCM16 quantization into a single pass in `normalizeBrowserCapturedPcm16()`, and remove the unused internal `client/pcm-resample.ts` helper.
- **Zero-copy PCM16 framing hot path.** `createPcmAudioPublisher` slices aligned little-endian PCM16 directly via `Int16Array` instead of per-sample `DataView` loops while keeping per-frame owned `Int16Array` buffers required by `@livekit/rtc-node`.

### Fixed

- **Isolated Node `Buffer` snapshots in `createPcmAudioPublisher`.** Uses `new Uint8Array(audio)` instead of `audio.slice()` so mutating a caller-supplied Node `Buffer` immediately after `publish()` cannot corrupt queued frames or carried remainder bytes.
- **Implemented `resetAudioOutput()` on the LiveKit room worker transport.** `createRoomTransport` now bumps an output generation counter, resets its PCM publisher, and clears the native `AudioSource` queue on barge-in or brain failure so stale frames stop immediately, including while `publishTrack` is still pending.

## 0.3.2 — 2026-12-11

Memory-safety and audio cleanup fixes. No peer range changes.

### Fixed

- **Prevented native ONNX/RNNoise init-vs-close leaks** when a LiveKit session closes while noise cancellation is initializing.
- **Stream & browser track teardown.** Closed inbound `AudioStream` instances and detached browser audio tracks on disconnect, wired `resetAudioOutput()` on barge-in, and fixed the stereo double-downmix bug in client PCM resampling.

## 0.3.1 — 2026-11-02

- **Requires `@plumbus/core` 0.8.3+ and `@plumbus/voice` 0.6.1+** (peers `">=0.8.3 <0.9.0"` / `">=0.6.1 <0.7.0"`, were `0.8.x` / `0.6.x`): this release imports `@plumbus/core/sdk` and `@plumbus/voice/session`, which earlier versions do not have. Upgrade core and voice together with this package.
- Upgrade the coordinated vendor pins to `@livekit/agents` 1.9.3 and `@livekit/rtc-node` 1.1.0, with `@livekit/noise-cancellation-node` `^0.3.0` (the first version whose peer accepts rtc-node 1.x; 0.1.x requires `^0.13`, which npm installs refuse next to rtc-node 1.1.0). This provides the upstream `LIVEKIT_AGENTS_PRELOAD_LOCAL_INFERENCE=0` opt-out for workloads using external endpointing. Both pins must move together; dependency tests enforce one native RTC binding. The flag defers local model loading, not necessarily the helper process.

- Use the voice session and core SDK/error entry points. Allow a dispatch-only parent to omit `createDependencies` when a child bootstrap module is configured; child entries still require governed dependencies. See [worker footprint](../../docs/voice/worker-footprint.md).

- Defer RNNoise WebAssembly imports until agent RNNoise is selected; disabled noise cancellation no longer loads the bundle.
- Defer the transport token-minting SDK import until token creation. The vendor agent SDK still imports it independently; this does not remove it from dispatched call processes. See [worker footprint](../../docs/voice/worker-footprint.md).

## 0.3.0 — Stabilization compatibility family

- Upgrade the framework test toolchain to **Vitest 5.0.4** and require Node 22.12+ on the 22.x line, Node 24.x, or Node 26+.
- Migrate Room and AudioStream constructor mocks to constructable implementations while retaining the audio/session assertions.

Requires the coordinated core 0.8 family. Follow the [stabilization upgrade guide](../../docs/upgrading-stabilization.md) and the installed `node_modules/@plumbus/core/instructions/stabilization.md`; update installed Plumbus packages together.

- Update Plumbus peers to `@plumbus/core` `0.8.x`, `@plumbus/voice` `0.6.x`. This minor line makes the compatibility change an explicit upgrade.
- Refresh package instructions and compatibility guidance for core 0.8 and agent wiring v21. Runtime APIs in this add-on are unchanged.

## 0.2.3 — 2026-09-30

### Fixed

- Pin `@livekit/agents` to **1.9.0** and raise `@livekit/rtc-node` to `^0.13.34`. The old `^1.4.6` range admitted `@livekit/agents` 1.9.1, which needs `@livekit/rtc-node` 1.x: a fresh install (npm in particular, as in a backend Docker image) then put a second rtc-node beside this package's 0.13, and the worker's room objects and our audio code ran on different native bindings. 1.9.0 is the newest release whose rtc-node peer (`^0.13.34`) this package satisfies.

### Security

- `@livekit/agents` 1.9.0 brings the patched `sharp` (0.35.4) and OpenTelemetry 2.x packages, clearing the high-severity `sharp` (libvips/libheif) and `@opentelemetry/propagator-jaeger` advisories that 1.4.x pulled in.

## 0.2.2 — 2026-09-23

- Frame provider PCM into at most 20 ms native captures in both transports, preserving samples and stream boundaries; prevents complete-reply audio chunks from wedging the LiveKit capture queue.

- Send voice events above 15 KiB through native LiveKit text streams, bounded to 256 KiB. Preserve ordering with regular data packets and cancel pending client readers on disconnect. Update the browser and agent together to `0.2.2` when enabling longer transcripts; configurable transcript limits require `@plumbus/voice@0.5.2`.

## 0.2.1 — 2026-09-10

### Fixed

- Publish the corrected package README without the added “Release family” banner, using normal `latest` publication. Runtime behavior and peer dependencies are unchanged from 0.2.0.

## 0.2.0 — 2026-09-10

### Upgrade boundary

- This release is an explicit minor-line upgrade. Previous caret ranges exclude it; install the coordinated core 0.7.x family and follow the [migration checklist](../../docs/upgrading-security-release.md). Packages publish to npm’s default `latest` dist-tag.

### Fixed

- Room-session shutdown is idempotent: concurrent or repeated `stop()` calls share one cleanup and one cost-recording attempt. Resources are released before awaiting accounting, including when accounting rejects or stalls.
- Failed room connection, track publication, or initial hello releases acquired resources while preserving the startup error. Native transport cleanup attempts every resource even when another close fails.
- The simulated worker integration now runs without credentials in the default suite; added lifecycle failure and concurrency regression tests. Public APIs and pricing remain unchanged.

### Agent instructions

- Updated packaged guidance for the security release and linked the core upgrade checklist. Refresh generated app instructions with `plumbus init --patch` (wiring v16).

### Security

- Include tenant identity in default room names when supplied by the voice runtime. Room resolvers receive optional tenant identity.

### Compatibility

- Explicitly configured room names remain unchanged; callers without a tenant keep their previous naming behavior. Clients should use returned room names, not reconstruct them. App-authorized shared rooms remain supported.
- Deploy with voice 0.5.0 and core 0.7.0 for automatic tenant propagation and the complete security release. [Migration guide](../../docs/upgrading-security-release.md).

## 0.1.4

### Fixed

- **LiveKit transport rate corrected to $0.0005/participant-minute** (was $0.02 — 40× the LiveKit Cloud Ship-tier WebRTC overage rate). Below each plan's included monthly allotment (5k–1.5M participant-minutes) the marginal cost is $0; this records the overage rate. A self-hosted agent joining the room bills as an ordinary participant.

## 0.1.3

### Changed

- **Mic capture tuned for STT input.** `micConstraintsForNoiseCancellation` now explicitly sets `voiceIsolation: false` (livekit-client defaults it to true — a hidden extra enhancement stage in front of STT input); the mic publish disables Opus DTX (silence suppression can swallow quiet speakers' soft speech onsets) and enables RED for loss resilience.

### Fixed

- **`parsePcmFormat` understands short-form audio formats** (`pcm16-16k` / `pcm16-24k` / `pcm16-48k`) in the agent worker instead of silently defaulting to 16 kHz — which was correct only by coincidence for `pcm16-16k`.


## 0.1.2

### Fixed

- Attach `LIVEKIT_VOICE_PRICING` on `LIVEKIT_TRANSPORT_REGISTRATION.pricing` so registry bootstrap seeds transport rates (transport recording still passes an explicit `cost` override).

## 0.1.1

### Fixed

- **Browser client bundle:** `./client` no longer imports `@plumbus/core` or `@plumbus/voice` package roots. Uses `@plumbus/core/errors` and `@plumbus/voice/noise-cancellation` so Next/Turbopack client builds do not pull CLI/drizzle/`node:fs` into the browser graph.

## 0.1.0

### Added

- Initial extraction of LiveKit transport, agent worker, noise cancellation, room join helpers, and browser session helpers from `@plumbus/voice` 0.3.0.
- Package entry points: `.`, `./client`, and `./worker`.
- Exports: `LIVEKIT_TRANSPORT_REGISTRATION` (with `toClientSessionPayload`), `mintLiveKitParticipantToken`, `startVoiceAgentWorker`, `joinVoiceRoomSession`, `startVoiceWorker`, `createVoiceAgentEntry`, `createInboundAudioStream`, `resolveAgentNoiseCancellationOption`, `createLiveKitVoiceSession`, `applyClientNoiseCancellation`, and related helpers.
- Workers require an explicit `registry` (from app bootstrap / `app/voice/registry.ts`). Omitting it throws — there is no soft-load fallback.
- An explicit registry that omits `transport.livekit` is rejected — workers do **not** silently inject `LIVEKIT_TRANSPORT_REGISTRATION`.
- LiveKit-named client helpers (`parseLiveKitVoiceDataPayload`, track/audio helpers) and worker contracts (`ConnectLiveKitWorkerArgs`, `StartVoiceAgentWorkerOptions`, …) live on this package (`./client` and `.`), not `@plumbus/voice` / provider-kit.
- Required env / credentials: `LIVEKIT_URL`, `LIVEKIT_API_KEY`, `LIVEKIT_API_SECRET`.
- Optional browser peers: `livekit-client`, `@livekit/krisp-noise-filter`.
