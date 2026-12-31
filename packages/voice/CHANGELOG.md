# Changelog


## 0.7.0-beta.5 — 2026-12-30 — usage is charged once

Peer range unchanged. No migration. Update the provider packages together with this one.

- **Fixed: voice usage is no longer charged again on every turn.** Providers that report a running total declare `usageIsCumulative`, and each turn records only what it added. Before, turn 3 was recorded with the usage of turns 1 to 3. **Recorded voice costs go down.**
- **Fixed:** an interruption or a failed answer clears the audio that still waits to be played.
- **Added (opt-in):** a TTS provider may set `maxConcurrentSynthesis: 2` to prepare the next sentence while one is playing.
- **Voice discovery** shares one `tsx` registration with `@plumbus/core`, removed once the voices are loaded, as before.
- **Faster:** audio format parsing, base64 decoding, session budgets and provider validation.

## 0.7.0-beta.4 — 2026-12-14 — main 0.6.3–0.6.4 merge and runtime/guard optimizations

Peer ranges unchanged. No migration.

- **From main (0.6.3–0.6.4):** picks up session, transport, security, and Tier 2 memory/GC fixes merged from `main`.
- **Performance:** `WeakMap`-cached `listVoiceProviderCatalog(registry)`, eliminated per-call Zod allocations in session tokens and file transcription admission checks, replaced un-clearable `AbortSignal.timeout` with a `finally`-cleared `AbortController`, parsed `Cookie` headers once in `resolveVoiceRequestCredential`, and cached normalized expected origins per guard config.
## 0.7.0-beta.3 — 2026-11-09 — security release

- **Requires `@plumbus/core` 0.9.0-beta.9 or later** (peer `">=0.9.0-beta.9 <0.10.0"`, was `">=0.9.0-beta.7 <0.10.0"`).
- **Breaking: cookie auth needs browser checks.** `registerVoiceRoutes` / `registerVoiceCloneRoutes` with `authCookieNames` but without both `csrfSecret` and `externalBaseUrl` is a startup error. With both, cookie-authenticated writes get an exact Origin check and a principal-bound CSRF token (`plumbus_voice_csrf` cookie, `x-plumbus-voice-csrf` header; `VOICE_CSRF_COOKIE_NAME` / `VOICE_CSRF_HEADER_NAME`, also from `@plumbus/voice/client`). `requireBrowserSecurity: false` keeps the old once-per-process warning. Bearer-only apps are unaffected.
- **Breaking: handshake tokens.** The WebSocket session token is accepted only in `Sec-WebSocket-Protocol` (`rejectQuerySessionToken: false` re-allows the query string) and only once per process (`singleUseSessionTokens: false` allows reuse). Tokens carry a `jti`.
- **`wsUrl` never trusts request headers in production.** With `externalBaseUrl`, `/session` builds `wsUrl` from it. Without it, production and staging (`PLUMBUS_ENV`, else `NODE_ENV`) return the same-origin path `/api/voice/<name>/stream` and warn once at registration; development and test still use `Host` / `X-Forwarded-Proto`. `wsUrlFromRequestHeaders: true | false` forces either.
- **From main (stable 0.6.2):** clone uploads (`POST .../clones`, `.../synthesize-reference`) stop at the sample limit while streaming instead of buffering the whole upload, and `synthesize-reference` rejects unknown providers before reading it; clone and voice-turn errors no longer send raw vendor text or Plumbus metadata to clients; an empty `websocketOriginAllowlist` warns once.

## 0.7.0-beta.2 — 2026-11-02

- **Requires `@plumbus/core` 0.9.0-beta.7 or later** (peer `">=0.9.0-beta.7 <0.10.0"`, was `">=0.9.0-beta.6 <0.10.0"`): the runtime imports `@plumbus/core/sdk`, which earlier betas do not have. On the beta line `@plumbus/core/sdk` does not export `createExecutionContext`; it stays on `@plumbus/core/runtime`, as before.

### From main (stable 0.6.1)

- Add opt-in `interruptions.whileWriting: 'restart'` for continuous server-STT sessions: speech recognised while the brain is still writing a reply (before synthesis) aborts that turn with `VOICE_TURN_SUPERSEDED_REASON`, emits `turn.interrupted` with `reason: 'superseded'`, and runs one combined turn with the aborted transcript prefixed to the new speech. `brain.run` now receives `turnId` on every call and `supersededTurnId` on the combined turn, so a brain can discard what it persisted for the superseded turn; `isVoiceTurnSuperseded(signal)` identifies the abort reason. The default `'queue'` keeps the existing behaviour; peers are unchanged.

- Add `@plumbus/voice/session` for worker runtime imports without HTTP/admin routes; support JavaScript-only voice and registry discovery with fail-fast compiled imports. Use core error/runtime subpaths instead of importing tooling. See [worker footprint](../../docs/voice/worker-footprint.md).

## 0.7.0-beta.1 — 2026-10-26

- **zod 4.** Keyed `z.record`s; definitions no longer freeze their zod schemas. Core peer `>=0.9.0-beta.6 <0.10.0`.

## 0.7.0-beta.0 — 2026-10-14 — core 0.9 beta family

### Upgrade boundary

- Beta prerelease of the coordinated core 0.9 family (core 0.9.x, UI 0.10.x, MCP 0.8.x, voice 0.7.x, other add-ons 0.4.x), published under the branch-named npm dist-tag `plumbus-next`. npm `latest` stays on the 0.8 stabilization family (core 0.8.1, UI 0.9.0, MCP 0.7.0, voice 0.6.0, auth 0.3.1, other add-ons 0.3.0).
- The 0.8 numbers went to that stable family on `main`, so the beta line moved up one minor: 0.7.0-beta.0 follows 0.6.0-beta.1 and contains everything in the previous betas plus the stable changes merged from `main` (stable 0.6.0). Install the whole beta family together and follow the [0.9 upgrade notes](../../docs/upgrading-core-0.9.md) and the [stabilization upgrade guide](../../docs/upgrading-stabilization.md).
- Plumbus peers are now `@plumbus/core` `>=0.9.0-beta.0 <0.10.0`; they stay prerelease-inclusive until the family goes stable.

### Added

- Add bounded uploaded-file transcription contracts, explicit provider registration, short invoking-context operations and actual token/media cost recording. App capabilities and flows retain durable state, rights, reservations and recovery; realtime APIs are unchanged.
- See [file transcription](../../docs/voice/file-transcription.md).
- The unpublished 0.6.0-beta.2 build named the job-creation reconcile `reconcileSubmission` and its result type `FileTranscriptionSubmissionResult`. They are `reconcileSubmit` and `FileTranscriptionSubmitResult` here, matching `submit` and `FileTranscriptionSubmitInput`. Rename both in code built against that tarball.

### From the earlier betas

- Server-side `resolveSttContext`, opt-in `tts.responseMode: reply`, STT confidence and provider error callbacks, and validated `transcript.maxChars` (0.6.0-beta.1, from stable 0.5.2).

### From main

- **Vitest 5.0.4** test toolchain and the Node floor `^22.12.0 || ^24.0.0 || >=26.0.0` (was `>=20.6.0`), with package instructions and compatibility guidance refreshed for core 0.8 and agent wiring v21 (stable 0.6.0).
- Runs on `@plumbus/core` 0.9.0-beta.0, which also carries the stable core 0.8.0 fixes (PLB-01..PLB-10: event delivery policy, Redis startup and claim/reclaim recovery, flow claim fencing, durable scheduler ticks and schedule definitions, retry deadlines and flow dead letters, durable job publication, configuration overrides and app config files) and core 0.8.1's background-loop fixes (scheduler poll, delayed-wake promoter).

## 0.6.4 — 2026-12-13

### Security

- **Bounded outbound buffering.** While bytes are already buffered, a TTS frame is dropped and counted when `bufferedAmount + frame` would exceed 8 MiB (reaching exactly 8 MiB is allowed). A frame sent on an empty buffer always goes out, whatever its size, as in 0.6.3. JSON data messages have no per-message size cap and get 1 MiB of headroom above the audio bound; a client that has stopped reading (bytes still buffered and the next data message would pass 9 MiB) is closed with `1013` instead of the server buffering without bound. `WebSocketTransportProvider.outboundDrops` reports the counts. No configuration change is needed; real `ws` sockets are called exactly as before.
- **Sockets without `bufferedAmount`** are now bounded too. The transport counts outbound bytes itself and drains them at `UNTRACKED_SOCKET_DRAIN_BYTES_PER_SECOND` (1 MiB/s, over five times 48 kHz stereo PCM). Such a socket is still called exactly as in 0.6.3 (`send(audio, { binary: true })`, `send(text)`), unless its `send` declares a third parameter: then it is passed a completion callback, and once it acknowledges a send only acknowledgements free space.
- **Behaviour change to note:** a voice client that stops reading for long enough that more than 9 MiB is queued is disconnected with close code `1013`. Before, the server kept buffering for it without limit.

## 0.6.3 — 2026-12-11

Memory-safety, audio pipeline, and transport performance fixes. No peer range changes.

### Fixed

- **Eliminated double-TTS WebSocket emission** by removing duplicate `onAudioChunk` pass-through alongside transport publishing.
- **Barge-in audio reset & backpressure.** Added optional `TransportProvider.resetAudioOutput?()` hook invoked on `bargeIn()`, guarded WebSocket outbound queue size, and forwarded `AbortSignal` / `reader.cancel()` across TTS fetches.
- **WebSocket lifecycle cleanup.** Made teardown idempotent, avoided scheduling idle timers on already-closed sockets, and fixed synchronous early-close races.
- **Audio hot paths.** Fixed stereo double-downmix bug in `audio-resampler.ts`, made `applyPcm16InputGain` single-pass, hoisted repeated regex/encoder allocations, and bounded `providerOptionsCache`.

## 0.6.2 — 2026-11-09

## 0.6.1 — 2026-11-02

- **Requires `@plumbus/core` 0.8.3 or later** (peer `">=0.8.3 <0.9.0"`, was `0.8.x`): the runtime imports `@plumbus/core/sdk`, which core 0.8.2 does not have. Upgrade core together with voice.
- Add opt-in `interruptions.whileWriting: 'restart'` for continuous server-STT sessions: speech recognised while the brain is still writing a reply (before synthesis) aborts that turn with `VOICE_TURN_SUPERSEDED_REASON`, emits `turn.interrupted` with `reason: 'superseded'`, and runs one combined turn with the aborted transcript prefixed to the new speech. `brain.run` now receives `turnId` on every call and `supersededTurnId` on the combined turn, so a brain can discard what it persisted for the superseded turn; `isVoiceTurnSuperseded(signal)` identifies the abort reason. The default `'queue'` keeps the existing behaviour; peers are unchanged.

- Add `@plumbus/voice/session` for worker runtime imports without HTTP/admin routes; support JavaScript-only voice and registry discovery with fail-fast compiled imports. Use core error/runtime subpaths instead of importing tooling. See [worker footprint](../../docs/voice/worker-footprint.md).

## 0.6.0 — Stabilization compatibility family

- Upgrade the framework test toolchain to **Vitest 5.0.4** and require Node 22.12+ on the 22.x line, Node 24.x, or Node 26+.

Requires the coordinated core 0.8 family. Follow the [stabilization upgrade guide](../../docs/upgrading-stabilization.md) and the installed `node_modules/@plumbus/core/instructions/stabilization.md`; update installed Plumbus packages together.

- Update Plumbus peers to `@plumbus/core` `0.8.x`. This minor line makes the compatibility change an explicit upgrade.
- Refresh package instructions and compatibility guidance for core 0.8 and agent wiring v21. Runtime APIs in this add-on are unchanged.

## 0.6.0-beta.1 — 2026-09-23

Carries 0.5.2 from `main` into the beta family.

- Add authenticated server-side `resolveSttContext` with bounded native recognition hints, resolved once per connection with serialized connection attempts. Use `@plumbus/voice-soniox` 0.3.0-beta.1 for Soniox context and error forwarding.
- Add opt-in `tts.responseMode: reply`: one brain call, response-aware tone metadata, one full-reply synthesis, ordered UI delivery and abort handling.
- Forward STT confidence to the brain; add provider error callbacks and opt-in missing-endpoint recovery without forcing a transcript final. Batch TTS no longer forwards duplicate events.
- Add validated `transcript.maxChars` on voice definitions (default stays 4,000 characters, with the normal trust and budget checks). The streaming TTS 200-character fallback splits at whitespace instead of inside words.

## 0.6.0-beta.0 — 2026-09-11 — core 0.8 beta family

### Upgrade boundary

- Beta prerelease of the coordinated core 0.8 family (core 0.8.x, UI 0.9.x, MCP 0.7.x, voice 0.6.x, other add-ons 0.3.x), published under the branch-named npm dist-tag `plumbus-next` (`latest` stays on the 0.7 family). Previous caret ranges exclude it; install the whole family together and follow the [0.8 upgrade notes](../../docs/upgrading-core-0.9.md). Internal peers use prerelease-inclusive ranges (for example `>=0.8.0-beta.0 <0.9.0`) until the family goes stable.

## 0.5.2 — 2026-09-23

- Add authenticated server-side `resolveSttContext` with bounded native recognition hints, once-per-connection resolution and serialized connection attempts. Use `@plumbus/voice-soniox@0.2.2` for Soniox context and error forwarding.

- Add opt-in `tts.responseMode: reply`: one brain call, response-aware tone metadata, one full-reply synthesis, ordered UI delivery and abort handling.
- Forward STT confidence to the brain; add provider error callbacks and opt-in missing-endpoint recovery without forcing a transcript final.
- Avoid duplicate forwarded events in batch TTS.

- Add validated `transcript.maxChars` on voice definitions, retaining the 4,000-character default and normal trust/budget checks.
- Make the streaming TTS 200-character fallback split at whitespace rather than inside words; preserve micro-fragment merging and flush behavior.

## 0.5.1 — 2026-09-10

### Fixed

- Publish the corrected package README without the added “Release family” banner, using normal `latest` publication. Runtime behavior and peer dependencies are unchanged from 0.5.0.

## 0.5.0 — 2026-09-10

### Upgrade boundary

- This release is an explicit minor-line upgrade. Previous caret ranges exclude it; install the coordinated core 0.7.x family and follow the [migration checklist](../../docs/upgrading-security-release.md). Packages publish to npm’s default `latest` dist-tag.

### Agent instructions

- Updated packaged guidance for the security release and linked the core upgrade checklist. Refresh generated app instructions with `plumbus init --patch` (wiring v16).

### Security

- Bound inbound WebSocket audio/control frames and pending input, serialize callbacks, and remove duplicate audio delivery. Warn when session budgets are absent; reject invalid budget/usage values and short session-token secrets.
- Pass tenant identity to room transports and attribute reference synthesis through the configured AI ledger.

### Fixed

- Wait for asynchronous assistant-text delivery before closing the TTS queue. A fast brain that emits a complete reply without awaiting callbacks could previously report `turn.completed` without speaking when the LiveKit data send was still pending. Delta delivery now preserves order, and delivery failures produce a failed turn instead of an unhandled rejection.

### Compatibility

- Preserve explicitly configured finite positive token lifetimes; the default remains 90 seconds. No new blanket 300-second ceiling.
- Existing clients must send audio frames ≤64 KiB and control frames ≤16 KiB; pending input is capped at 256 KiB. These intentional limits replace unlimited input. Use a real session-token key of at least 32 non-padding characters.
- For the complete security fixes, deploy with core 0.7.0 and LiveKit 0.2.0 when used. [Migration guide](../../docs/upgrading-security-release.md).

## 0.4.5

### Fixed

- **Per-minute-audio pricing falls back to a character estimate** — `calculateVoiceCost` for `audioOutputSeconds`-priced models (Deepdub 0.1.4+) now converts `characters` at the vendor-published ~1,000 chars/min when no exact audio duration is available, so direct-utterance cost rows (hearing repair, replay) keep a nonzero estimate instead of silently recording $0.

### Added

- **`onHearingRepair` app hook on `defineVoice`** — hearing repair is now split into framework-owned mechanism and app-owned content. The session controller keeps only signal-level detection: an endpoint with no transcript after speech energy (`reason: 'empty'`) and any transcript below the configured confidence threshold (`reason: 'low_confidence'`). The hook is called with `{ reason, transcript?, confidence?, language?, sessionId }` and returns the text to speak (a bare string or `{ text, tone }`), or `undefined`/`null` to suppress the repair. A suppressed (or hookless) `low_confidence` signal lets the turn proceed normally with what was heard; `empty` without a hook keeps the built-in Hebrew/English default line (backwards compatible). The optional `tone` is resolved against `toneProfiles` and mapped through the TTS adapter's `mapDeliveryTone(...)` like a `resolveTone` result, so repair utterances can carry per-turn `targetGender` / `voiceId` delivery controls. A throwing hook falls back to the `empty` default line; for `low_confidence` there is no fallback — the turn simply proceeds.

### Removed

- **The proper-name content judgment from the framework** — `looksLikeUncertainProperName`, the `'uncertain_name'` repair reason, and the built-in "spell the name" lines are gone. Deciding that a transcript is a *name* is app-level content judgment; the framework now reports only the raw `low_confidence` signal and lets the app's `onHearingRepair` hook decide. **Migration:** apps that relied on the built-in spell-the-name behavior must implement it in `onHearingRepair` (the hook receives the raw transcript and confidence).

## 0.4.4

### Added

- **Backchannel continuers** — opt-in via `stt.options.backchannelEnabled` (default `false`). Same knobs as 0.2.0 / 0.4.3: `backchannelPauseMs` (default 900), `backchannelMinTranscriptChars` (default 40), `backchannelCooldownMs` (default 6000), `backchannelPhrases` (flat array or `{ he, en, default }` map). Audio-only: no `assistant.delta`, no `Playing`. Resume speech, endpoint grace, an in-flight turn/repair, `dispose()`, and transport loss all abort or suppress the continuer. Isolated one-syllable particles can be mangled by TTS providers — prefer multi-character phrases in the pool. Cost rows use `voice.backchannel`.
- **`DeliveryTone.voiceId`** — optional per-turn voice override carried through tone profiles and `resolveTone` results to the TTS adapter's `mapDeliveryTone`. Enables emotional style-variant switching on providers whose voices ship as per-register style prompts of the same speaker (see `@plumbus/voice-deepdub` 0.1.3). Providers without per-call voice selection ignore it.
- **Sentence-chunker micro-fragment merging** — the streaming turn pipeline always merges chunks shorter than 8 characters into the following sentence instead of synthesizing them as an isolated, contextless call. A leading hesitation like "המממ..." synthesized alone is read as disconnected syllables; merged into its sentence it reads naturally. This unblocks generation-time written hesitations in voice replies. There is no `defineVoice` / `tts.options` knob (`minChunkChars` exists only on the internal `createSentenceChunker()` helper used by tests). Short first sentences (`כן.`, `Yes.`) wait for the next sentence; that delay is intended.

### Fixed

- **The live transcript mirror shows stitched speech** — when resumed speech is stitched onto a deferred pre-pause fragment (grace window or in-flight queue), the emitted `stt.partial`/`stt.final` events now carry the full stitched text instead of the bare resumed fragment. Previously the client's transcript mirror silently dropped the pre-pause speech until the turn committed, making long answers appear to vanish.
- **In-flight speech is re-queued, not dropped** (server-STT continuous mode; the web-speech client mode is unchanged) — an utterance whose endpoint fires while a brain turn or hearing-repair prompt is still in flight is kept pending and its endpoint is replayed through the normal grace window once the in-flight work settles. Multiple utterances queued during one turn are stitched in order. Previously the `turnInFlight` guard silently swallowed the turn trigger and the next utterance overwrote the pending transcript (crossed-thread / lost-answer behavior in continuous sessions). The replay never fires while a cumulative utterance is still open (its own endpoint delivers the stitched transcript — replaying mid-utterance would duplicate the overlap) and never after `dispose()`/transport loss (no post-teardown ghost turns). Barge-in discards speech queued before the interrupt; speech arriving after it still becomes the next turn.
- **Session lifecycle hardening** — `dispose()` now gates late STT callbacks (a suspended endpoint chain settling after teardown no longer starts a ghost turn) and clears the pending transcript; `notifyTransportLost()` uses the same `#disposed` gate (and clears pending) so a late endpoint, a newly armed silence timer, or a repair/turn `finally` that already captured the queued flag cannot start a ghost turn into a dead transport, and also disarms any already-armed grace/failsafe timers; barge-in now also cancels a turn waiting in the endpoint grace window (previously a no-op unless a turn was already in flight); grace/failsafe timer rejections are contained instead of becoming unhandled rejections; an empty `stt.final` control frame no longer clobbers a pending transcript; the silence-failsafe queue no longer snapshots a still-open cumulative utterance (word duplication); and the speech-energy gate now reads post-gain audio, so `enableInputNormalization` speakers get hearing repair instead of being silently below the threshold.
- **The JS linear resampler warns when it engages** — it has no anti-alias filter, so a live-path resample is silent quality loss; it now logs loudly (once per rate pair) with guidance to align the transport audio format with the STT format instead.
- **Endpoint-grace stitching survives cumulative partials** — the deferred pre-pause fragment is re-prefixed on every server STT partial instead of being consumed by the first one, so resumed speech that produces more than one partial event (all real server providers) no longer clobbers the words spoken before the pause.

## 0.4.3

### Added

- **Voice cloning** — `ClonedVoice` / `VoiceCloneProvider` types; `TTSProviderRegistration.clone`; `createVoiceCloneProvider`, `supportsVoiceCloning`, `synthesizeWithVoiceReference`; ownership-aware `registerVoiceCloneRoutes` (create-persist rollback, `listOwnedClones`, optional `referenceAccess` for instant-reference preview).
- **`VoiceUsageKind`** includes `'clone'` for persist create/delete usage records.

## 0.4.2

### Added

- **`registerVoicePricing()` / `resetRegisteredVoicePricing()`** — add-on pricing rows feed `lookupVoicePricing` / `calculateVoiceCost`. `createProviderRegistry()` auto-registers each `*_REGISTRATION.pricing` field so Soniox/Deepdub/etc. ledger USD is non-null after the provider-package split (without requiring a LiveKit-style `cost` override on every STT/TTS record).

## 0.4.1

### Added

- **`@plumbus/voice/noise-cancellation`** — thin browser-safe export of noise-cancellation enums/types (`NoiseCancellationPlacement`, `SerializedNoiseCancellation`, …). `@plumbus/voice-livekit/client` must import these from this subpath (or keep them type-only), not from `@plumbus/voice` — the package root pulls server runtime + `@plumbus/core` CLI into the Next client graph.

## 0.4.0

### Changed

- **Breaking:** `deepdub`, `soniox`, `elevenlabs`, `minimax`, and `livekit` ship as separate `@plumbus/voice-*` packages. They are **not** auto-registered — apps must pass each package’s `*_REGISTRATION` into `createProviderRegistry({ stt/tts/transport })` and pass that registry to routes/workers. `@plumbus/voice` does **not** peer-depend on the add-ons.
- **Breaking (imports):** LiveKit session/agent APIs moved to `@plumbus/voice-livekit` / `./client` (`createLiveKitVoiceSession`, `applyClientNoiseCancellation`, `createVoiceAgentEntry`, `createInboundAudioStream`, `resolveAgentNoiseCancellationOption`, `startVoiceAgentWorker`, `joinVoiceRoomSession`, `startVoiceWorker`, `mintLiveKitParticipantToken`, bootstrap helpers).
- **Breaking:** `beforeSession.livekit` → `beforeSession.room`. `POST /api/voice/:name/token` is transport-agnostic (any minting transport; websocket still uses `/session`). Session tokens accept any non-empty `voice_transport` string (no hard-coded `livekit` allow-list).
- Dropped vendor runtime dependencies from `@plumbus/voice` (`@deepdub/node`, `@soniox/node`, `@livekit/*`, `@shiguredo/rnnoise-wasm`, `livekit-server-sdk`, `livekit-client` peers).
- The ElevenLabs provider moved to `@plumbus/voice-elevenlabs` and uses `@elevenlabs/elevenlabs-js` (`textToSpeech.stream()`). The hand-rolled flash WebSocket path and `chunkLengthSchedule` are gone.
- `fetchCatalogJson` / `VoiceCatalogFetch` accept an optional request `body` for POST catalog endpoints (e.g. MiniMax `POST /v1/get_voice`).
- `normalizeVoiceList` maps provider `voice_name` fields to `displayName`.

### Added

- `@plumbus/voice/provider-kit` subpath for provider add-on authors.
- `loadAppVoiceRegistry()` — loads `app/voice/registry.ts` (`voiceProviderRegistry` + optional `voiceProviders`) for CLI/workers.
- `TransportProviderRegistration.toClientSessionPayload` for transport-agnostic `/token` responses.
- Public export needed by add-ons: `VoiceSessionController`, `recordVoiceCost` (optional `cost` override for add-on pricing).

### Removed

- `loadVoiceAddons()`, `VOICE_ADDON_PACKAGES`, `voiceAddonMissingHint`, `createRegistryForVoices`, `resolveAddonCredentialsFromEnv`, and all soft-load / install-hint maps.
- OpenAI STT/TTS (now `@plumbus/voice-openai`) plus all other cloud/vendor descriptors, models, and pricing.
- LiveKit-named types/helpers from `@plumbus/voice` / provider-kit / client.
- Dead `src/runtime/worker-cli.ts` (superseded by `plumbus voice worker`).

See [docs/upgrading-voice-provider-packages.md](../../docs/upgrading-voice-provider-packages.md).

## 0.3.0

### Added

- LiveKit noise cancellation matrix on `transport.options.noiseCancellation`:
  - **Client Krisp** via `@livekit/krisp-noise-filter` (`placement: 'client'`)
  - **Agent Krisp** via `@livekit/noise-cancellation-node` (`placement: 'agent'`)
  - **OSS agent/client RNNoise** via `@shiguredo/rnnoise-wasm`
  - **OSS agent DTLN** scaffold (requires `onnxruntime-node` + model dir / `PLUMBUS_DTLN_MODEL_DIR`)
- Token route exposes `noiseCancellation` for browser client auto-wiring in `createLiveKitVoiceSession()`
- Helpers: `parseNoiseCancellation`, `createInboundAudioStream`, `applyClientNoiseCancellation`
- Docs: [`instructions/noise-cancellation.md`](./instructions/noise-cancellation.md)

### Fixed

- `@plumbus/voice/client` keeps browser NC in `client-noise-cancellation.ts` so Next.js/Turbopack never bundles agent-only deps (`@livekit/rtc-node`, `@plumbus/core` CLI, etc.)

## 0.2.0

### Changed

- STT providers can declare `capabilities.endpointDetection`. When a provider (e.g. Soniox) sets it and endpoint detection is enabled, the continuous-session controller drives turns purely from the provider's `onEndpoint` signal and no longer schedules its silence-timer failsafe. Apps can re-enable the failsafe with a positive `stt.options.endpointSilenceMs`.
- Soniox STT maps `stt.options.endpointSensitivity` to the SDK's `endpoint_sensitivity` field.
- `VoiceSessionController` supports `stt.options.endpointGraceMs` to defer endpoint-triggered turns; resumed speech within the grace window cancels the pending turn and is stitched onto the deferred utterance.
- Optional `stt.options.backchannelEnabled` emits audio-only continuers during reflective pauses without a brain turn; tuned via `backchannelPauseMs`, `backchannelMinTranscriptChars`, `backchannelCooldownMs`, and `backchannelPhrases` (flat array or `{ he, en, default }` map). `speakDirectUtterance` accepts `emitAssistantText` and `announcePlaying` (default `true`) for audio-only backchannels.

### Fixed

- Soniox STT now treats the in-stream `<end>` control token as the authoritative end-of-speech signal (in addition to the SDK's derived `endpoint` event), so turns fire on Soniox's own boundary instead of falling back to the controller's silence-timer failsafe. Endpoint is de-duplicated per utterance.
- Hebrew STT regression test locks in Soniox token spacing across streamed final/pending tokens (no collapsed inter-word spaces).
- Deepdub TTS reconnects once when its WebSocket drops before `generateToBuffer` (stale session after worker/network interruption).
- Grace-window resume no longer drops the first half of an utterance: the controller stitches deferred transcript text onto resumed STT fragments before firing the turn.

### Added

- Backchannel continuers: `stt.options.backchannelEnabled` plus pause/min-chars/cooldown/phrases tuning; phrases may be a flat array or language-keyed map (`{ he: [...], en: [...] }`); audio-only via `speakDirectUtterance({ emitAssistantText: false, announcePlaying: false })`.
- `streaming-turn-pipeline` awaits `onAssistantDelta` so text data frames flush before TTS audio is published.
- Client `tts.speak` control now resolves the voice's delivery tone (including a per-turn `targetGender`) before synthesis, so message replay matches the same voice/gender as live turns.
- `VOICE_STT_DEBUG_TOKENS=true` logs raw Soniox token payloads for STT diagnostics.

## 0.1.0

### Added

- LiveKit continuous voice: `beforeSession.livekit` token minting, `mintLiveKitParticipantToken`, `joinVoiceRoomSession`, `startVoiceAgentWorker`, streaming brain+TTS pipeline, Soniox endpoint detection and `context.terms`, Deepdub multiplex WS with abort/barge-in, `plumbus voice worker`, `createLiveKitVoiceSession` client helper (16 kHz PCM16 capture + PTT data), and `docs/voice/livekit-continuous-voice.md`.

### Added (initial)

- `@plumbus/voice` realtime voice runtime: `defineVoice`, `runVoiceTurn`, `registerVoiceRoutes`, `startVoiceWorker`.
- Provider registry with Soniox, OpenAI Whisper/Realtime/TTS, Deepdub, MiniMax, ElevenLabs, browser/web-speech client adapters, LiveKit and WebSocket transport.
- Cost ledger integration via `recordVoiceCost`, session budgets, and `ctx.ai.checkProviderCostBudget` pre-checks.
- Catalog/admin routes, client browser helpers (`@plumbus/voice/client`), smoke and e2e test suite, quality harness script.
- `resolveVoiceOpenAICredentials` helper bridging Plumbus AI bootstrap config to voice OpenAI adapters.
