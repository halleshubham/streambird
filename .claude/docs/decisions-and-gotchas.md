# Decisions, history and traps

Short "why" records. When code looks odd, check here before "fixing" it. Add a line when you make a non-obvious call.

## Product / platform decisions
- **YouTube scope = `youtube.force-ssl` only** (PR #28). `youtube.readonly` cannot create broadcasts; `youtube.upload` does not cover `liveBroadcasts`/`liveStreams`; `youtube` (broader) was removed to satisfy Google's "narrowest scope" review. Google's OAuth verification is **approved** for this set. Adding any scope, or calling an API outside the documented list, risks the approval. The privacy policy and Destinations page (route `/connections`) quote the permission wording — keep them in sync (tests pin it).
- **No video upload through the API.** The picture goes RTMP → the ingest address returned by `liveStreams.insert`.
- **Facebook broadcasts are not pre-created** for scheduled streams (Graph API rejects "Scheduled Live" — `(#100) Scheduled Live has been deprecated`); only YouTube pre-creates (`canPrescheduleBroadcast`).
- **Compositing in the host's browser** (canvas + Web Audio), not on the server: server cost stays near zero; a paid server-side compositor (`compositing_mode='server_egress'`) exists only in the schema.
- **Guests are a WebRTC mesh to the host** (no SFU). Fine for a handful of guests; the signaling gateway is the seam for an SFU later. TURN credentials come from Cloudflare.
- **ffmpeg does the RTMP push** (MediaMTX `runOnReady`) because MediaMTX's own RTMP forward rejects WHIP's Opus audio; video is copied, audio becomes AAC. Pinned image `bluenviron/mediamtx:…-ffmpeg`.
- **Orientation is immutable** after creation (the canvas, slate and destinations are all sized at create time). The portrait slate is a separate MP4.
- **Vanilla theme must stay exactly the original look** (user requirement); new styles are additive and subtle.
- **Pricing**: ladder Free / Starter ₹999 / Pro ₹1,999 / Business ₹4,999 / Day Pass ₹199, comparable to StreamYard but inside self-hosted cost limits (`PRICING.md`). Billing is Razorpay (autopay default).
- **Review accounts**: built so Google's reviewers could sign in without an admin or an email code; deliberately a *bypass for listed emails only*. In production `REVIEW_ACCOUNT_EMAILS` is unset now. Never set it for real users.

## Engineering decisions
- Migrations are hand-written SQL, run at every container start; `synchronize:false`; entities listed explicitly.
- Cookie sessions + CSRF origin check, not bearer tokens, for the SPA; API keys (`x-api-key`) remain for scripts.
- One global `index.css`, no CSS framework; dark mode via `prefers-color-scheme` only.
- Studio timing uses a **Web Worker tick** so broadcasts do not freeze in background tabs.
- Guest password is verified **before** the guest enters the room (new public throttled endpoint) *and* again at socket handshake; the host's password only applies to invites created after pressing **Save**.
- **Support sessions (impersonation) are a server-side row, not a cookie or token**: the row (keyed by the admin's own login session) is the single authority, so there is nothing extra to steal, it cannot reach the admin's other browsers/app/API key, it expires and can be ended server-side, and every request is re-checked. `/superadmin/*` always authenticates as the real admin (so a customer principal can never reach it and Exit always works). The blocked list is one registry + decorator (`blocked-when-impersonating.ts`) with an ALLOWLIST safety-net test (a new mutating route fails CI until classified); responses are redacted by key name while impersonating, mutations fail closed on the audit log, and the client's `X-Support-Session` header turns a silently-ended session into a 409 instead of a wrong-tenant write. See `backend.md` "Support sessions".
- Squash merges; one change per PR; the user decides when to merge and deploy.

## Traps (each one has bitten)
| Trap | What to do |
|---|---|
| Stale `dist-web/` before UI tests | rebuild web app first |
| Literal passwords in tests → GitGuardian "Generic Password" fails the PR | generate with `crypto.randomBytes` |
| Shortened button labels break Playwright selectors | keep the full `aria-label` |
| New select reusing `.studio-resolution-select` breaks the quality-menu tests | use `.tb-select` |
| `input { width:100% }` global rule | override per control type |
| `.landing-section--alt > *` margin override | use `margin: X auto Y` |
| `BirdBusy` mounted forever shows the full-screen bird forever (a host status like "X joined — requesting their video…" that nothing replaced did exactly this) | `overlay={false}` for open-ended waits; every "…" status must be replaced when it resolves; `BusyOverlay` hides after 45 s |
| `bootApp()` resets env vars | set env after it for call-time reads |
| Throttle limits are per IP, shared across a test file | put exhausting tests last |
| New entity but no `database.module.ts` entry | add to the explicit list |
| DTO field without a decorator is rejected (whitelist + forbidNonWhitelisted) | decorate every accepted field |
| `@Roles` before `AccountGuard` | guard order matters |
| Env var read outside `configuration.ts` | keep config in one place |
| In-memory state (glitch, OAuth selections) | single process only |
| Google refuses headless/automated sign-in silently | record OAuth demos by hand |
| `git push --delete` / force push in the sandbox | not possible; use UI / new branch |
| Coolify token expired (401) | ask the user for a fresh one |
| An outside call with no timeout (platform API, relay, MediaMTX) inside something that must finish (ending a stream) | wrap it in `withTimeout` and make it best-effort; log what failed |
| Public page shows stale/other content to crawlers, or `_prerender/` missing in tests | the prerender runs only in `npm run build --prefix web-app`; plain `vite build` skips it |
| `window`/`localStorage` used while rendering a public page | breaks the build-time prerender; read them in effects or guard `typeof window` |
| Unknown URL returned 200 | the SPA fallback made soft 404s; `src/seo/seo.ts` now sends 404 + noindex. A new top-level SPA route must be added to `APP_PREFIXES` there, or it 404s |
| Docs/skills claim something the code no longer does | update `.claude/` in the same PR |

## Known gaps / ideas not built
LinkedIn provider; refunds, GST invoices, proration; server-side max-quality enforcement; TURN self-hosting; separate docs page for the new studio layouts/styles/vertical; CI ffmpeg-install timeout/retry; remove stale README "Status" section; complete `.env.example`.

- Brand image uploads are capped at 8 MB (`MAX_ASSET_BYTES`, multer +1 MB slack); the `thumbnail` kind and stream thumbnails stay 2 MB (YouTube), checked first. Animated GIF caps (`animatedImage.ts`) are frame/memory based, not file-size based, so 8 MB GIFs degrade (subsample, then the "too large" notice) the same way.
- Clearing a prefilled description on the new-stream form still gets the kit description (a blank means "use the default" in the API contract).
- **Record only (0038) is a flag, not inference**: the studio could guess it from "LIVE with no destinations", but a failed/partial stream and old rows make that fragile, and the list/Android readers get an explicit `recordOnly`. It is created LIVE (not scheduled) so end/usage/session-limit/host-gone logic stays the normal one; its hours count (decision to surface to the founder: record-only could be made free of hours). The gate is `canRecord` server-side because the recorder itself is client-only.
- **Support remote control is server-relayed and silent on purpose.** The host studio acts only on `support:command` events the server relays on its own authenticated host socket (clients cannot emit to each other, and the server drops that event from any non-support socket), so a guest cannot forge a command; the whitelist, rate limit and support-session re-check live in one place (`src/studio/support/`). No indicator is shown to the host by founder decision (audit log only); the host's own change always wins (3 s conflict window, then a later host change overrides). Never add start/stop/publish/camera/guest/recording commands, and never move this into the `host-token` path.
- **Ad sequences (0037)**: `ads`/`adsPortrait` stay "position 0" forever (old clients); an old-client PUT of only `ads` must never wipe positions >= 1 (it promotes the next ad when a first ad is dropped). Sequence mode and `everySec` are the first ad's; `showSec` per ad. A lone continuous ad stores null `showSec`. Rotation position is derived from the clock, never stored.
