# Voice Security — Agent Rules

Read this before exposing any voice routes.

## Non-negotiable rules

- **S1:** Always validate websocket `Origin` against an app-owned allowlist.
- **S2:** Prefer explicit Bearer/session-token auth for the websocket handshake over ambient cookies.
- **S3:** Treat `web-speech` transcript text as untrusted `client-stt` input. Never bill it as authoritative STT usage.
- **S4:** Mint short-lived scoped session tokens. Include `voiceName`, `sessionId`, and transport claims.
- **S5:** LiveKit tokens must use LiveKit credentials, not the app auth secret.
- **S6:** Apply session duration / concurrency / media caps through the voice budget path, not just per-call AI limits.
- **S7:** Never return `apiKey`, `apiSecret`, `voicePromptId`, or provider responses to the browser.
- **S8:** Never log raw transcripts or raw audio payloads.
- **S9:** Guard catalog routes behind admin access.
- **S10:** If a voice session is ephemeral/client-derived, document that any caps derived from the client are advisory.
- **Clone HTTP:** ownership on every per-id route; `listOwnedClones` only for list; create-persist rollback; stricter `referenceAccess` for synthesize-reference. See [`voice-cloning.md`](./voice-cloning.md).

## Hardening defaults (on since voice 0.7)

- Set `externalBaseUrl` on `registerVoiceRoutes` so `wsUrl` is an absolute URL from the public origin. Without it, production/staging (`PLUMBUS_ENV`, else `NODE_ENV`) returns the same-origin path `/api/voice/<name>/stream` and never reads `Host` / `X-Forwarded-Proto`; `wsUrlFromRequestHeaders: true` restores header-derived URLs (only behind a proxy that controls those headers).
- With cookie auth (`authCookieNames`), `csrfSecret` + `externalBaseUrl` are required on `registerVoiceRoutes` and `registerVoiceCloneRoutes` — registration throws otherwise. `requireBrowserSecurity: false` opts out (warning only). Browser clients must echo the `plumbus_voice_csrf` cookie in the `x-plumbus-voice-csrf` header (`VOICE_CSRF_COOKIE_NAME` / `VOICE_CSRF_HEADER_NAME`).
- `rejectQuerySessionToken` defaults to `true`: send the token as `Sec-WebSocket-Protocol: voice-session.<token>`. `false` also accepts `?sessionToken=`.
- `singleUseSessionTokens` defaults to `true`: each handshake token works once per process (not across replicas); reconnects need a fresh `/session`. `false` allows reuse until expiry.
- Details: `/docs/voice/security.md`.

## Do's

- **Do** send the websocket session token in `Sec-WebSocket-Protocol` where possible.
- **Do** keep token TTLs short (handshake-oriented, not long-lived session cookies).
- **Do** document app-owned CORS, `SameSite`, and `trustProxy` responsibilities.
- **Do** add tests asserting that session and token responses do not contain secrets.

## Don'ts

- **Don't** put voice tokens in URLs — `?sessionToken=` is rejected unless `rejectQuerySessionToken: false`.
- **Don't** reuse `AUTH_SECRET` for LiveKit signing.
- **Don't** expose `GET /api/voice/catalog*` anonymously.
- **Don't** rely on browser transcript text for billing, compliance evidence, or security-sensitive truth.

## Deeper reference

- `/docs/voice/security.md`


## Enforced transport limits (0.5.0)

Audio messages are capped at 64 KiB, JSON control messages at 16 KiB, and pending input at 256 KiB. Split client audio before sending; do not remove limits to accept large buffers. Callbacks are serialized and frames are delivered once. Outbound TTS frames are dropped (counted in `outboundDrops`) when bytes are already buffered and `bufferedAmount + frame` would exceed 8 MiB; a frame on an empty buffer always goes out. Data messages have no per-message cap and get 1 MiB more headroom; a client that stops reading past that is closed with 1013. A socket without `bufferedAmount` is bounded by the transport's own count of unacknowledged bytes (a 1 MiB/s drain, or send callbacks when its `send` declares a third parameter); it is otherwise called exactly as before. Keep TTS chunks small. Missing budgets warn but do not create implicit media caps: configure `sessionBudget` explicitly where needed. Token secrets require at least 32 non-padding characters. Token lifetimes must be finite positive whole seconds; retain an app's valid configured lifetime rather than inventing a 300-second maximum.

Follow `node_modules/@plumbus/core/instructions/upgrading-security-release.md` for credentials, audit, and coordinated versions.
