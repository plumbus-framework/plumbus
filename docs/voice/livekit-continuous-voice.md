# LiveKit continuous voice integration

This guide documents how to wire a continuous (always-listening) LiveKit voice
stack onto `@plumbus/voice`. Coding agents in a consumer app should open
`node_modules/@plumbus/voice/instructions/continuous-sessions.md` first (what
the runtime already does, knobs that exist, knobs that do not).

Install the transport add-on first:

```bash
pnpm add @plumbus/voice @plumbus/voice-livekit
```

It is provider- and app-agnostic: substitute your own voice name, language(s),
STT/TTS providers, and brain input. Install alone does **not** register LiveKit —
pass `LIVEKIT_TRANSPORT_REGISTRATION` into `createProviderRegistry({ transport })`
and that registry into `registerVoiceRoutes` / workers. Browser session helpers
import from `@plumbus/voice-livekit/client`; agent/worker APIs
(`startVoiceAgentWorker`, `mintLiveKitParticipantToken`, `joinVoiceRoomSession`)
import from `@plumbus/voice-livekit` (or `./worker`). See
[upgrading-voice-provider-packages.md](../upgrading-voice-provider-packages.md).

## Session minting

Use `POST /api/voice/:name/token` with a `beforeSession` hook that returns
room mint options and execution context:

```ts
beforeSession: async (ctx, voice, body) => ({
  room: {
    roomName: sessionId,
    identity: userId,
    tokenTtlSeconds: 3600,
    // App-defined metadata forwarded to the agent (see participant context below).
    metadata: { sessionId, language: 'en' },
    attributes: { tenantId },
  },
  execution: {
    userId,
    tenantId,
    // App-defined brain input keys.
    input: { sessionId },
  },
}),
```

The route passes `beforeSession.room` into the transport’s `mintSession()` (LiveKit via `LIVEKIT_TRANSPORT_REGISTRATION`).

Browser participant tokens include LiveKit agent dispatch in the JWT `roomConfig`:

```json
{
  "roomConfig": {
    "agents": [{ "agentName": "<voice-name>", "metadata": "{\"sessionId\":\"...\",\"language\":\"en\"}" }]
  }
}
```

`mintSession()` sets `agentName` to the voice name so `plumbus voice worker` is
dispatched when the browser joins. Worker participant tokens from
`connectWorker()` omit `roomConfig` to avoid recursive dispatch.

## Participant context

The worker parses LiveKit participant metadata into a typed session context and
forwards a small set of well-known fields to the brain when present:
`sessionId`, `tenantId`, `language`, and `projectId`. Anything else you put in
`metadata` is preserved and passed through. Use these to thread app identifiers
(such as a session or project id) and the recognition language into your brain
hook without coupling the framework to your domain.

The agent binds the session to the participant it built the execution context
from (the first non-agent participant). Audio tracks and data packets from any
other participant identity in the room are dropped, with one `console.debug` line
per ignored sender and message kind, so in a shared or static room another
participant cannot speak or send transcript/control messages under the first
participant's user and tenant. Data packets with no sender participant (sent
through the LiveKit server API) are still processed.

## Agent child-process bootstrap

LiveKit runs the default agent entry in a forked child process. The CLI dispatch
parent validates voice/provider definitions without constructing the application
resource context. The child starts with an empty runtime registry.
`plumbus voice worker` sets `PLUMBUS_VOICE_AGENT_BOOTSTRAP_MODULE` to
`@plumbus/core`'s `dist/cli/voice-agent-bootstrap.js`, which exports
`bootstrapVoiceAgentRuntime()`. On the first dispatched job, the child imports
that module, discovers `app/voices/*`, resolves providers from env, and builds
Plumbus `createDependencies` before handling audio/STT.

`@plumbus/core` emits that file via `pnpm run build:voice-cli`. Apps that link
the framework packages locally (file/workspace deps) must run that build (and
rebuild `@plumbus/voice`) before `pnpm install` so the pnpm file-dependency
snapshot includes the bootstrap module.

The child process inherits the worker environment, so AI provider env such as
`AI_DEFAULT_PROVIDER` and `AI_OPENAI_API_KEY` must be present on
`plumbus voice worker`. By default, the bootstrap loads app server extensions
(`app/server.ts`) so DB-backed `resolveAiOverrides` and prompt overrides are
available to the voice brain. To avoid loading unrelated application features,
export explicit resources and shared AI hooks from `app/voice/runtime.ts`. The child
and `--room` mode then use the scoped bootstrap without importing `app/server.ts`;
the dispatch parent always skips the application context.
See [worker footprint and migration](./worker-footprint.md).

## Agent audio track

Server workers publish assistant audio on the `agent-voice` track by default.
Override per voice with `agentAudioTrackName`:

```ts
transport: {
  provider: 'livekit',
  mode: 'continuous',
  options: {
    agentAudioTrackName: 'agent-voice',
    roomResolver: ({ sessionId }) => sessionId,
  },
},
```

## Continuous conversation

- Set `transport.mode: 'continuous'`
- Use an STT provider with endpoint detection (e.g. Soniox with
  `enableEndpointDetection: true`)
- The worker narrows STT `language_hints` from participant metadata
  (`language: '<code>'`) and enables strict hints for the session, so a
  single-language project defaults to that language's recognition.
- Optional `stt.options.contextTerms` supplies domain vocabulary to providers
  that support a context/terms bias.
- Soniox sessions send `language_hints_strict` automatically when exactly one
  language is hinted (the vendor's top documented accuracy lever — combined
  with the worker's per-session language narrowing, single-language sessions
  run fully restricted). Override with `stt.options.languageHintsStrict`.
- STT-input guidance: feed the recognizer raw microphone audio. Client-side
  noise cancellation (especially Krisp BVC) measurably degrades STT accuracy
  (Krisp's own benchmarks: ~2x WER on BVC-processed input); if noise
  cancellation is needed, place it off the STT path. The client mic disables
  Opus DTX and browser `voiceIsolation` for the same reason.
- `VoiceSessionController` auto-runs turns on STT endpoint/final events
- Soniox signals end-of-speech via its in-stream `<end>` control token (and the
  SDK's derived `endpoint` event); the provider forwards this as `onEndpoint`.
  Because Soniox declares `capabilities.endpointDetection`, the controller drives
  turns purely from that signal and does **not** schedule a silence-timer
  failsafe. Providers without reliable endpoint detection still use the failsafe
  (`stt.options.endpointSilenceMs`, default 4000 ms); apps can force the failsafe
  back on for any provider by setting a positive `endpointSilenceMs`.
- Optional `stt.options.endpointSensitivity` (Soniox SDK range `-1`..`1`, default
  `0`) tunes how eagerly the provider declares end-of-speech; negative values wait
  longer before emitting `<end>`.
- Optional `stt.options.endpointGraceMs` (milliseconds, default `0`) defers the
  turn after `onEndpoint` so a user who resumes speaking within the window does not
  trigger a half-finished utterance. The grace timer is cleared on new transcript
  audio, barge-in, turn start, and session teardown. If speech resumes during the
  grace window, the controller prepends the deferred utterance (captured at endpoint
  time) onto the resumed STT fragment so the full answer reaches the brain. The
  deferred fragment stays prefixed across every cumulative partial of the resumed
  utterance until a turn actually starts, and the emitted `stt.partial`/`stt.final`
  events carry the stitched text so client transcript mirrors show the full
  pending speech live.
- Speech that completes while a reply or hearing-repair prompt is still being
  spoken is **not** dropped: the controller keeps it pending (further utterances
  stitch onto it), and once the in-flight turn settles it replays the endpoint
  through the normal grace window, so an answer given over the assistant's reply
  becomes the next turn instead of silently vanishing. The replay never fires
  while a cumulative utterance is still open — the utterance's own endpoint
  delivers the stitched transcript — and never after the session is disposed or
  the transport is lost. Barge-in during a reply still discards the pending
  turn — an explicit interrupt means the user is restarting (barge-in is a
  no-op while a repair prompt plays).
- Optional `interruptions.whileWriting: 'restart'` (default `'queue'`) changes
  what happens when the user speaks while the brain is still **writing** the
  reply, before speech synthesis starts (`Transcribing` / `AwaitingLLM`; with
  `tts.responseMode: 'reply'` that is the whole brain call). The first
  recognised words abort the turn with `VOICE_TURN_SUPERSEDED_REASON`, emit
  `turn.interrupted` with `reason: 'superseded'` and `agent.state: Listening`,
  and prefix the aborted transcript to the new speech, so `stt.partial` shows
  the combined answer and the next endpoint runs **one** combined turn (replayed
  after the aborted turn unwinds if it is still in flight). Nothing the aborted
  turn emits afterwards reaches the client, and it is never synthesized. Speech
  after synthesis starts keeps the queue behaviour above. The combined turn's
  `brain.run` receives `supersededTurnId` (the aborted turn's `turnId`); a brain
  that persists records per turn (keyed by `args.turnId`) discards the
  superseded turn's records there, before reading history, because the combined
  transcript re-sends them. `isVoiceTurnSuperseded(args.signal)` tells the
  aborted brain call why it stopped. Barge-in, a hearing repair or teardown
  before the combined turn drops `supersededTurnId` with the pending speech.
  Server STT only; each restart discards the brain call in progress.
- Optional `stt.options.backchannelEnabled` (default `false`) emits short
  audio-only continuers during reflective pauses mid-utterance without starting
  a brain turn or writing `assistant.delta`. Tuned via `backchannelPauseMs`
  (default `900`), `backchannelMinTranscriptChars` (default `40`),
  `backchannelCooldownMs` (default `6000`), and `backchannelPhrases` (flat
  `string[]` or `{ he, en, default }` map). The controller picks the pool from
  the detected `#pendingLanguage`, falling back to session language.
  Backchannels are suppressed while endpoint grace is active, a turn or repair
  is in flight, or the session is disposed / the transport is lost. Resume
  speech aborts an in-flight continuer. Isolated one-syllable particles can be
  mangled by TTS — prefer multi-character phrases in the pool.
- The sentence chunker always merges micro-fragments shorter than 8 characters
  into the following sentence's synthesis call, so a reply opening with a
  written hesitation ("המממ...") is synthesized with its sentence context
  instead of as an isolated fragment read as disconnected syllables. This is
  a runtime default, not a `defineVoice` / `tts.options` setting — do not add
  `minChunkChars`. Short first sentences (`כן.`, `Yes.`) wait for the next
  sentence; that delay is intended.
- Call `bargeIn()` (or send `{ type: 'barge.in' }` over LiveKit data) to
  interrupt playback
- Send `{ type: 'tts.speak', text: '<utterance>' }` over LiveKit data (or
  `session.sendControl`) to replay assistant text through server TTS without
  starting a brain turn — used for message replay in voice-enabled UIs

### Sensitive listening and hearing repair

Voices can enable STT input normalization before audio reaches the provider:

```ts
stt: {
  options: {
    enableInputNormalization: true,
    targetRmsDb: -24,
    maxGainDb: 18,
    inputGainDb: 3,
    lowConfidenceThreshold: 0.55,
    contextTerms: ['<domain-term>', '<domain-term>'],
  },
},
```

`VoiceSessionController` logs PCM peak/RMS for the first useful frame and warns
on sustained low input levels. When the STT endpoint fires with no transcript
after speech energy, or a transcript arrives below the configured confidence
threshold, the controller can speak a short repair prompt via TTS only (no brain
turn persisted). The framework owns only the signals and the mechanism —
detection, timing, playback, and cost recording (`voice.hearing_repair`) — while
the **app owns every content decision** via the `onHearingRepair` hook on
`defineVoice` (see
[defining-voices.md](./defining-voices.md#hearing-repair-hook)): the hook
receives the repair reason (`'empty'` / `'low_confidence'`), the raw transcript
and confidence, the detected language, and the session id, and returns the text
to speak (optionally with a delivery `tone`), or `undefined`/`null` to suppress
the repair speech — a suppressed low-confidence repair lets the turn proceed
with what was heard. With no hook configured, only the `empty` signal speaks a
built-in Hebrew/English default line; the framework never guesses what a
low-confidence transcript contains.

STT token `confidence` and `language` metadata are forwarded on `stt.partial` /
`stt.final` events when the provider supplies them.

## Streaming brain + TTS

`runVoiceTurn()` uses `runStreamingTurnPipeline()` when the TTS provider supports
streaming. Assistant deltas are sentence-chunked (sentence terminators,
paragraphs, approximately 200-character word-boundary fallback) and synthesized
serially by default (`maxConcurrentSynthesis = 1`), protecting stateful
single-socket providers such as Deepdub. Concurrency-safe providers can opt in
to bounded 1-sentence lookahead prefetching by declaring
`maxConcurrentSynthesis: 2` (for example, `@plumbus/voice-minimax` with
`tts.options.streamingMode: 'websocket'` and `lookahead: true`); playback order remains
strictly ordered and buffered audio is bounded at 256 KiB per stream. Opt-in
lookahead counts against vendor concurrency limits and may bill a prefetched
sentence if barge-in cancels playback before that sentence is heard. When using
MiniMax WebSocket pooling, idle sockets close after `idleTimeoutMs` (default
`90_000` ms) and `flush()` tears down pooled sockets on turn/session shutdown.

TTS providers stream PCM. When a provider's SDK emits a container format (such as
`wav`), the adapter strips the container header and forwards raw PCM frames — the
LiveKit agent track publishes PCM, so container formats must never be forwarded
directly as realtime room audio. The agent's output track sample rate is taken
from `tts.options.sampleRate` (decoupled from the STT input rate); the worker
builds `pcm16;rate=<sampleRate>;channels=1` for the published track and defaults
to 16 kHz when unset. Set `sampleRate` to the provider's native synthesis rate
to avoid resampling artifacts.

## Workers

| Command | Use case |
|---|---|
| `plumbus voice worker` | Production/dev agent dispatch (auto-joins rooms) |
| `plumbus voice worker --room <sessionId>` | Dev worker joins a specific room |
| `startVoiceAgentWorker()` | Production LiveKit agent dispatch — import from `@plumbus/voice-livekit` |
| `joinVoiceRoomSession()` | Programmatic single-room join — import from `@plumbus/voice-livekit` |

Apps typically run the worker via `plumbus voice worker` alongside the app dev
process — no app-local worker file required. The CLI dynamically imports
`@plumbus/voice-livekit` and loads `app/voice/registry.ts` via
`loadAppVoiceRegistry()` (`voiceProviderRegistry` + optional `voiceProviders`).
`startVoiceAgentWorker()` calls LiveKit's `initializeLogger()` before
constructing `AgentServer` (required by `@livekit/agents` since 1.4).

`@plumbus/voice-livekit` pins `@livekit/agents` to 1.9.4 with `@livekit/rtc-node`
`^1.2.1`: the worker and this package must share one rtc-node (the room objects
cross between them), so this package's rtc-node range has to sit inside the
agents release's peer range (`^1.1.0` for 1.9.1 and later). A dependency test
(`livekit-dependency-compat.test.ts`) fails if they ever resolve different copies.

For `joinVoiceRoomSession()` and the legacy `startVoiceWorker()` wrapper, call
`stop()` during shutdown. Concurrent or repeated calls share one cleanup and one
transport cost-recording attempt, including when that attempt fails. Shutdown
attempts all resource cleanup before awaiting accounting, so a rejected or hanging
cost recorder cannot keep the room connected. The returned promise still waits
for accounting and rejects on cleanup or accounting failure. A failed connection
or initial session hello releases acquired resources and preserves the original
startup error. Transport cleanup attempts track, audio source, and room teardown
independently, even if one fails.

## Client

```ts
import { createLiveKitVoiceSession } from '@plumbus/voice-livekit/client';

const session = await createLiveKitVoiceSession({
  voiceName: '<voice-name>',
  tokenUrl: '/api/voice/<voice-name>/token',
  authHeader: `Bearer ${appToken}`,
  tokenRequestBody: { sessionId, language: 'en' },
  onEvent: (event) => console.log(event),
  onAudioChunk: (pcm16) => playPcm16(pcm16), // pcm16;rate=16000;channels=1
});
await session.connect();

// Push-to-talk over LiveKit data channel
await session.ptt.down();
await session.ptt.up({ transcript: 'optional client transcript' });
```

Requires optional peer dependency `livekit-client`. Agent audio is played through
a single hidden `HTMLMediaElement` attached to the subscribed agent track
(canonical LiveKit playback). Reconnects and duplicate `TrackSubscribed` events
remove stale sinks before attaching the next one. Optional `onAudioChunk`
receives resampled 16 kHz mono PCM16 for diagnostics/visualization only — it must
not be the audible playback path. `normalizeBrowserCapturedPcm16()` fuses float32
clamping, `NaN`-to-`0` normalization, linear resampling to 16 kHz mono, and PCM16
quantization into a single pass without intermediate PCM buffers.

The client accepts voice events (data packets and large-event text streams) and
the agent audio track only from an agent participant: a participant LiveKit marks
as an agent (agent participant kind or agent permission — what
`startVoiceAgentWorker()` joins as) or the `voice-agent:<voice-name>` identity that
`joinVoiceRoomSession()` joins with. Pass `agentIdentity` to accept only one
specific identity instead. Events and `agent-voice` tracks from other
participants are ignored, so another participant in a shared room cannot inject
transcripts or play audio as the assistant. Data packets with no sender
participant (sent through the LiveKit server API) are still delivered.

## Long answers and TTS word boundaries

Set `transcript.maxChars` on the voice definition when an application accepts longer answers than the 4,000-character default. The normal governed voice turn still performs trust validation, accounting and brain invocation. Large agent events use LiveKit native text streams; the browser reassembles the original event before delivering it, preserving order with subsequent state packets. Both browser and worker require the updated LiveKit add-on. See [configuration](./configuration.md).

TTS continues to emit complete sentences and merge leading micro-fragments with the following sentence. The 200-character fallback is now a soft size target: it cuts only at whitespace, never inside a word, Hebrew niqqud or an emoji sequence. A streamed word is held until whitespace or final flush; a single unbroken token may exceed 200 characters. This changes request boundaries without classifying or rewriting the text. Adjacent complete sentences are still separate synthesis requests; combining them for prosody would require a separate listening/latency experiment.

## Recognition failure and missing endpoints

Streaming STT adapters can report failures through `STTProviderConnectArgs.onError`. The controller emits `error` with `voice.stt_failed` and disposes the session. Applications should retain previously delivered partial text for explicit review; no final transcript or brain turn is invented.

For a reliable-endpoint provider, optional `stt.options.endpointTimeoutMs` detects pending text with no endpoint or recent speech energy. The timeout resets on transcript activity, checks speech energy, emits `voice.stt_incomplete`, and disposes the session. It is opt-in, requires a finite positive number, and applies when `endpointSilenceMs` has not explicitly enabled forced silence finalization. This timeout is a recovery notification, never automatic submission.

The Soniox adapter reports connection and SDK errors, clears rejected connection promises so reconnect can work, and ignores callbacks from obsolete sessions. Client recovery UI should handle both stable error codes and preserve partial/final status across reload. See [configuration](./configuration.md).

## Bounded PCM delivery

Both worker transports divide provider PCM into at most 20 ms LiveKit frames. A provider can return several seconds of audio in one chunk; passing that chunk to one `AudioSource.captureFrame` can exceed the native queue capacity and stall permanently after the first audio block. Framing preserves PCM samples, rate, channels and ordering; incomplete sample bytes carry into the next chunk and reset on disconnect. It does not split TTS text, add silence or synthesize again. The bug reproduced in a real browser call with Deepdub 3.3 and a complete reply. Regression tests cover long chunks, odd byte boundaries, stereo alignment and concurrent publication.

Each emitted frame owns its sample buffer: rtc-node marshals the underlying buffer from offset zero, so a subarray view would replay earlier samples. Regression checks exercise that native buffer contract as well as logical sample order.

On the inbound path, `forwardRemoteAudio` and `LiveKitTransportProvider` wrap each received LiveKit `AudioFrame.data` buffer with a zero-copy `Uint8Array` view (`new Uint8Array(data.buffer, data.byteOffset, data.byteLength)`) rather than slicing/copying per frame. Because these views share the underlying `ArrayBuffer` (and may carry a non-zero `byteOffset`), they are **not** transferable via `structuredClone(chunk, { transfer: [chunk.buffer] })` — any downstream consumer that needs exclusive buffer ownership or transferability must copy first (for example `chunk.slice()`).
