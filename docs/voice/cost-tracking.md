# Voice Cost Tracking

Voice spend belongs in the same AI ledger as text prompts. `@plumbus/voice` does not create a parallel billing system; it writes STT/TTS/transport usage into the shared `onAICostRecorded` flow.

## Required `costContext.projectId`

Ledger rows are written only when `costContext.projectId` is present. Thread it from the voice brain input (for example `brainInput.projectId` on LiveKit participant metadata) through:

- **`recordProviderUsage()`** (runtime-internal) — per-turn STT and TTS after `runVoiceTurn()`
- **`recordLiveKitTransportCost()`** (exported by `@plumbus/voice-livekit`) — on LiveKit agent shutdown; computes USD via add-on pricing and passes it into `recordVoiceCost`
- **`recordDirectUtteranceCost()`** (runtime-internal) — auxiliary TTS (backchannels, hearing repair, `tts.speak` replay)

The runtime calls the internal helpers automatically when `projectId` is present on the turn/session context. App code should thread `projectId` on brain input and use exported helpers (`recordLiveKitTransportCost` from `@plumbus/voice-livekit`, `recordVoiceCost` from `@plumbus/voice`, `ctx.ai.recordProviderCost`) for adjunct costs.

Without `projectId`, `onAICostRecorded` skips the row silently.

## Operation names

Use stable `costContext.operationName` values (not turn UUIDs):

| Operation | When |
|-----------|------|
| `voice.transcribe` | STT usage after a turn |
| `voice.synthesize` | Main reply TTS after a turn |
| `voice.transport` | LiveKit session on agent shutdown |
| `voice.backchannel` | Continuer TTS during a pause |
| `voice.hearing_repair` | Repair-prompt TTS |
| `voice.replay` | Client `tts.speak` replay |

App-owned LLM adjuncts (for example `interview.classify_tone`) should pass the same `costContext` shape into `ctx.ai.generateWithUsage` or call `ctx.ai.recordProviderCost(entry, costContext)` directly.

## Model pricing keys

`usage()` returns either the usage of the last turn or, when the provider sets `usageIsCumulative: true`, a running total for the provider instance. For a running total each turn is charged only what was added since the previous one, and usage of a non-billable turn is left out. All built-in and add-on providers report running totals.

Provider `usage()` may report vendor model IDs (`stt-rt-v5`, `dd-etts-3.2`). `recordProviderUsage()` maps them to ledger pricing keys via `resolveSttCostModelKey` / `resolveTtsCostModelKey` (for example `soniox-stt`, `deepdub-phantom-x`) so `calculateVoiceCost` returns non-null USD. Cloud/vendor add-on packages own their descriptor, static models, and pricing constants (`LIVEKIT_VOICE_PRICING`, `SONIOX_VOICE_PRICING`, …) and attach them on `*_REGISTRATION.pricing`. `createProviderRegistry()` registers those rows into `lookupVoicePricing` automatically — install + register is enough; no separate pricing bootstrap. Built-in providers keep pricing in `@plumbus/voice`. `recordVoiceCost` also accepts an optional `cost` override (LiveKit transport uses this).

## Persisting usage in app ledgers

`AICostRecord` carries optional `mediaUsage` (seconds, characters, participant-minutes) alongside token counts. When writing to an app-owned ledger (for example via `onAICostRecorded`), call **`deriveLedgerUsage(record)`** from `@plumbus/core` to map the hook payload to `{ usageKind, usageQuantity, usageQuantitySecondary? }` — STT → `audio_seconds`, TTS → `characters` (or `audio_output_seconds` for per-minute-billed vendors like Deepdub), transport → `participant_minutes`, otherwise → `llm_tokens` with provider-reported in/out tokens. Quantities are often fractional (for example `32.4` audio seconds); store them in decimal/double-precision columns, not integers.

## Operations

Use these `operation` values:

- `transcribe` — STT
- `synthesize` — TTS. Deepdub (0.1.4+) meters seconds of generated audio (`audio_output_seconds` in the ledger) — the vendor bills per minute of generated audio; direct-utterance paths (repair/replay) estimate seconds from characters at ~1,000 chars/min. Other TTS providers meter characters of input text.
- `transport` — realtime session infrastructure
- `clone` — persisted voice create/delete (`VoiceUsageKind: 'clone'`, typically `unit: 'events'`, quantity 1). Clone usage is recorded via usage helpers / observability even when no USD pricing row exists.

## `recordVoiceCost(...)`

Use `recordVoiceCost(...)` when the provider call did not already flow through a core `ctx.ai.*` helper.

```ts
await recordVoiceCost(
  { ai: ctx.ai },
  {
    operation: 'transport',
    provider: 'livekit',
    model: 'livekit-cloud',
    mediaUsage: {
      connectionMinutes: 2,
      participantMinutes: 4,
    },
    latencyMs: 120_000,
    costContext: {
      projectId: 'acme',
      serviceArea: 'voice',
      operationName: 'voice.transport',
    },
  },
);
```

## Rollups

Typical rollup dimensions:

- per turn (`sessionId` / turn identifier in `costContext`)
- per session
- per user / tenant
- per provider or model

Voice costs are easiest to reason about when they sit next to LLM costs in one reporting path.

## Session budgets

`createVoiceSessionBudget()` is the package-level helper for session-scoped caps such as:

- max connection minutes
- max participant minutes
- max audio input seconds
- max concurrent streams
- max STT characters relayed in a session

Pass the config through `registerVoiceRoutes({ sessionBudget: { ... } })`. WebSocket sessions also honor optional lifecycle limits via `sessionLifecycle` or the same budget config:

- `maxSessionDurationSeconds`
- `idleTimeoutSeconds`

`check()` and `record()` validate config and usage payloads through a module-hoisted Zod schema that snapshots each property once (rejecting non-records, negative/non-finite numbers, and thenables without TOCTOU getter re-reads), check limits directly without per-frame state cloning, and return a frozen singleton `{ allowed: true }` on the allow path. `VoiceSessionController` calls `budget.check()` followed by `budget.record()`, so custom or spread-decorated budget wrappers always run their custom enforcement hooks.

That complements the core AI budget layer, which is primarily token/USD oriented.

## Pre-turn daily budget checks

Before a turn starts, `runVoiceTurn()` calls:

```ts
ctx.ai.checkProviderCostBudget({
  estimatedCostUsd: estimateVoiceTurnCost({ voice }).estimatedCostUsd,
});
```

Use this to block runaway STT/TTS spend against the shared daily cap without waiting for post-hoc ledger rollups.

## `cost: null`

Unknown pricing is not the same as zero usage.

Use `cost: null` when:

- the provider/model is known but current pricing is unavailable
- you still want to preserve usage volume in the ledger

Use `0` only when the pricing model truly evaluates to zero.

## Transport estimates

Realtime transport is often estimated rather than measured as exact provider billing. When in doubt:

- prefer `participantMinutes` over only `connectionMinutes`
- document estimation strategy
- keep it queryable via the shared ledger

## Related docs

- [testing.md](./testing.md)
- [security.md](./security.md)
- [../ai/ai-integration.md](../ai/ai-integration.md)

## Uploaded-file transcription

Use `recordFileTranscriptionCost` from `@plumbus/voice/transcription` for token-billed file jobs, not the realtime duration approximation. It preserves actual aggregate tokens/audio duration and returns separate audio/text usage for a tenant ledger adapter. Unknown usage or prices stay null and must keep durable reservations unsettled. See [file transcription](file-transcription.md).
