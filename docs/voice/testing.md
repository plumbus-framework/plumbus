# Testing Voice

`@plumbus/voice` uses a tiered test strategy so CI can catch wiring regressions quickly without vendor keys.

## Smoke tiers

### Tier 0 — pure

No server and no network. Cover:

- `defineVoice`
- provider catalog boot + credential validation
- provider contract invariants
- sentence chunking
- pricing helpers

### Tier 1 — in-process runtime

Run `runVoiceTurn()` or `mockVoiceRuntime()` with mock providers:

- one complete push-to-talk turn
- client STT relay (`web-speech`)
- client TTS (`browser-tts`)
- cost-record assertions

`@plumbus/voice-livekit` also runs a simulated worker integration in the default suite. It registers the LiveKit transport explicitly, injects a fake room connection, drives a turn, and checks transport cost recording and disconnect on shutdown. It requires no vendor credentials and does not verify a real LiveKit room connection.

Lifecycle regressions cover concurrent/repeated shutdown, rejected and pending cost recorders, individual cleanup failures, initial hello failures, and partially initialized native connections. Assertions check that remaining resources are released and that accounting is attempted only once per session.

Include delayed `onAssistantDelta` callbacks when testing real transports: a brain can emit deltas without awaiting them. The runtime must drain pending delivery before flushing/closing the TTS queue, preserve token order, and fail the turn if delivery rejects. Immediate in-memory callbacks alone do not cover this race.

### Tier 2 — HTTP smoke

Fastify `inject()` tests for:

- session route auth
- access denial
- no-secrets-in-response assertions
- admin-guarded catalog routes
- health route

### Tier 3 — websocket handshake smoke

In-process websocket tests for:

- valid session token => `session.hello`
- invalid/expired token rejected
- one control/audio round-trip with mock/browser TTS bytes
- streaming `stt.partial` events when server STT is active

### Tier 4 — optional live vendor checks

Behind `VOICE_LIVE_TEST=1` (skipped in default CI). Soniox and Deepdub run from their add-on packages and skip live requests when their credentials are missing. The Whisper smoke in `@plumbus/voice-openai` also requires `OPENAI_API_KEY` and `VOICE_WHISPER_SPEECH_WAV` (an absolute path to a WAV containing speech you can send to OpenAI). Vitest skips the live case if any of these settings are absent. The offline test exercises the same registration and upload path with a mocked SDK and a silent WAV, where an empty transcript is valid.

## Where provider tests live

`@plumbus/voice` has **no** dependency on the `@plumbus/voice-*` packages (optional peers only), so its tests never import them:

| Test kind | Package |
|---|---|
| Vendor wire/live tests (`openai`, `soniox`, `deepdub`, `elevenlabs`, `minimax`, `livekit`) | the matching `@plumbus/voice-*` package |
| Route/registry tests needing an add-on provider id | `@plumbus/voice`, using local fake registrations (`src/providers/__tests__/fake-registrations.ts`) |
| Browser bundle guard | both `@plumbus/voice` (`client/index.js`) and `@plumbus/voice-livekit` (`client.js`) |

Two guards protect the split and should stay green: `public-api-surface.test.ts` (the `@plumbus/voice` export surface) and `dependency-hygiene.test.ts` (zero vendor SDK deps or imports in `@plumbus/voice`).

## Manual scripts

After `pnpm build`:

```bash
pnpm --filter @plumbus/voice smoke
pnpm --filter @plumbus/voice exec tsx scripts/quality-harness.ts /path/to/input.wav
```

`quality-harness.ts` runs WAV → STT → echo brain → TTS → `.out.wav` using Soniox+Deepdub when those env vars are set, otherwise OpenAI or mock fallbacks. With no credentials, the mock writes half a second of silence at the input sample rate and channel count. The Soniox/Deepdub profile explicitly imports those packages and registers them.

## `@plumbus/voice/testing`

The testing subpath exports:

- `mockSTTProvider`, `mockTTSProvider`, `mockTransportProvider`
- `createVoiceTestContext`
- `mockVoiceRuntime`
- `hebrewTranscriptFixtures`
- `pcmSampleFrames`

Use these before reaching for custom stubs.

## E2E pattern

For package-level end-to-end tests, use `createE2EServer()` from `@plumbus/core/testing` and register voice routes in the server hook. That gives you:

- a real HTTP server
- standard auth/dependency wiring
- a real websocket round-trip

without requiring a consumer app repo.

## What default CI should avoid

- real vendor credentials
- brittle full-string snapshots of event streams
- assertions that depend on exact prompt wording or provider timing

## Related docs

- [client-stt.md](./client-stt.md)
- [security.md](./security.md)

Complete-reply regression tests cover one brain call, ordered UI deltas, tone selection after the response, whole-reply TTS with preserved words/hesitation, and cancellation before speech. STT recovery tests cover connection failure, reconnect, stale callbacks, missing endpoints and retained partial text without a forced brain turn. These mocked tests do not evaluate microphone recognition or audible naturalness.

Catalog tests inject a fetch fixture even when checking static model metadata: the fake add-on also provides listVoices, so leaving fetch unspecified accidentally performs a real DNS/network request.

Recognition-context tests cover resolution before connection, concurrent hello calls, authorization/size errors, non-reconnection on supplied transcripts, and exact context forwarding into the Soniox SDK. Deepdub tests retain explicit 3.2 compatibility while live probes verify the new 3.3 request. Audio-file existence is transport/model-availability evidence, not proof of pronunciation quality.
