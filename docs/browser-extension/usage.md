# Browser extension usage

## Prerequisites (app-owned)

Plumbus core registers `/health`, `/ready`, and capability routes only. Your API host must also provide:

1. **Auth routes** — at minimum `POST /api/auth/login` → `{ token, user? }`. Optional `POST /api/auth/refresh` and `POST /api/auth/logout` (same contract as `@plumbus/ui` Next.js apps).
2. **CORS** — allow the extension origin (`chrome-extension://…` or `moz-extension://…`). Use an allowlist in production.
3. **Access policies** — capabilities invoked from the extension must admit authenticated JWT callers (deny-by-default).

Full auth/CORS examples: [`packages/browser-extension/instructions/browser-extension.md`](../../packages/browser-extension/instructions/browser-extension.md).

## Scaffold

From your Plumbus app root:

```bash
plumbus browser-extension scaffold ./extension \
  --app-name my-app \
  --api-base-url https://api.example.com
```

| Option | Default | Description |
|--------|---------|-------------|
| `output-dir` (positional) | `extension` | Output directory (must not be repo root unless `--force`) |
| `--app-name <name>` | nearest `package.json` name | Extension display name |
| `--api-base-url <url>` | — | **Required.** Absolute `http:`/`https:` API base |
| `--browser <target>` | `both` | `chrome`, `firefox`, or `both` — controls emitted scripts |
| `--force` | `false` | Overwrite hand-editable shell files; also permits scaffolding into repo root |
| `--json` | `false` | Machine-readable result on stdout |

### Generated artifacts

- `extension/` — WXT project (popup, background, content script, auth store, typed client)
- `.plumbus/generated/browser-extension/src/client/` — cached typed client (`api.ts`) and its default auth helper (`auth.ts`)

Re-run scaffold after capability changes. `src/client/api.ts` is **always** regenerated; other shell files are skipped unless `--force`.

To repair an older scaffold missing `src/client/auth.ts`, update core, UI and the extension package, then rerun the scaffold command without `--force`. Existing shell customizations are preserved. Apps that include `.plumbus/generated` in their TypeScript build also receive the helper alongside the cached client, even before any capabilities are defined. The synchronous helper supplies no default credentials. The background worker awaits `authHeaders()` from `src/auth-store.ts` and passes explicit headers on each request and retry.

For successful capability calls, `invoke()` returns `{ ok: true, data }` where `data` is the output or, for a queued job, `{ jobId, status: "accepted" }`. After regenerating, remove any extra unwrap of the HTTP envelope from your popup or content scripts.

A successful void capability returns `{ ok: true, data: null }` through `invoke<void>()`. This keeps `data` present during JSON serialization, including after a token refresh. Direct client calls still resolve to `undefined`. For existing extensions, compare `entrypoints/background.ts` and `src/invoke.ts` with a fresh scaffold in a separate directory and merge the changes into your customized shell. Regenerating the client alone leaves those files unchanged.

## Build and load

```bash
cd extension
pnpm install
pnpm dev:chrome    # or pnpm dev:firefox
```

Load the unpacked build from `.output/` (WXT prints the path).

## Architecture

```
popup login ──fetch──▶ ${apiBaseUrl}/api/auth/login
     │  token                      │
     └────────────────────────────▶ browser.storage.local
                                           ▲
popup / content ─invoke(key,input)─▶ background service worker
                                           │  Authorization: Bearer …
                                           │  explicit capability registry
                                           ▼
                               ${apiBaseUrl}/api/<domain>/<capability>
```

Content scripts call `invoke()` only — they never read the token directly.

## Programmatic API

For custom tooling (mirroring the CLI):

```ts
import {
  generateBrowserExtensionScaffold,
  selectSampleCapability,
  hostPermission,
  apiOrigin,
  assertValidAppName,
  assertValidClientExportName,
} from '@plumbus/browser-extension';
```

See the [package README public API table](../../packages/browser-extension/README.md#public-api).

## Related

- [README.md](./README.md) — index
- [CLI reference](../cli/commands.md#plumbus-browser-extension-scaffold)
