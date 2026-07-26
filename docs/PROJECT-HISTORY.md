# Project history and complete handover

**Read this first.** This document is the full record of the Vertical Live
project — the original idea, every decision and why it was made, everything
that was built, what was verified versus assumed, and exactly where things
stand. It exists so the project can be picked up cold, by the owner, by any
developer, or by an AI assistant, with zero outside context.

**To resume with an AI assistant:** open a session on this repository and say
*"Read docs/PROJECT-HISTORY.md and the other docs, then continue from the
'Where things stand' section."* That restores everything.

Written 26 July 2026, at the end of the initial build session.

---

## 1. The original idea, as the owner stated it

> Vertical Live. It live streams to Facebook from webcam or professional
> camera in vertical format. vMix can do it, but you need to pay heavily. OBS
> can't do it natively — you need a Vertical plugin installed. So I vibecoded
> a simple Windows application to address the problem precisely for myself.
>
> It takes a video feed in landscape format and crops it to vertical, and live
> streams 720x1280 at 3.5 Mbps to Facebook. It can record locally in 1080x1920
> at 10 Mbps. It detects video and audio sources automatically, or you
> refresh. It has an audio meter, audio-video manual sync and noise
> cancellation. Live streaming uses 128 kbps audio, recording 160 kbps. You
> can live stream only, record only, or both simultaneously. The live
> streaming button turns amber when the app detects a weak connection and it
> holds on without stopping the stream until the internet is strong again.
>
> I want to make it in a way that I can make money with it — many streamers
> would pay for it, maybe once or monthly. I thought of building it not from
> scratch but using OBS as the engine, so I don't have to keep paying for
> Ecamm.

Every feature in that description now exists in this repository, rebuilt as a
production codebase with tests.

---

## 2. The decisions, in order, with reasons

### OBS was rejected as the engine → FFmpeg instead
libobs (OBS's engine) is GPL-2.0 licensed. Linking it into a paid
closed-source app would legally force the whole app's source code to be given
to every customer, who could then redistribute it free — which destroys the
"sell it once or monthly" business model. Driving a separately-installed OBS
by remote control is legal but means every customer must install and maintain
OBS, which destroys the "one button, no setup" selling point. So the app is
built directly on **FFmpeg** (LGPL — legal to ship with a closed app), which
also gave precise control over the feature that matters most (see §4).
Full reasoning: `docs/DESIGN.md`, `docs/LICENSING.md`.

### Windows-only was rejected → Electron, Windows + macOS
Verified during the session: **Ecamm Live is macOS-only** (about $16–40/month,
vendor says no Windows version planned). The original plan — a Windows app to
replace Ecamm — contained a contradiction: Ecamm users are on Macs. The app is
therefore built on Electron so one codebase ships to both platforms.

### Positioning: simplicity product, not technology product
Verified during the session: **OBS 31.x+ ships vertical multi-canvas natively,
free** (OBS 30.2 added Multitrack Video; 32.1 in April 2026 added canvas
support to obs-websocket; the free Aitum Vertical plugin has done this for
years). Nearly every listed feature — device detection, audio meter, per-source
sync offset, RNNoise noise suppression, simultaneous stream+record, dynamic
bitrate — already exists free in stock OBS. Conclusion: the sellable value is
that a non-technical person goes live vertically in three clicks without
learning OBS. The buyers who pay for that are businesses (churches, Facebook
live-commerce sellers, real-estate agents, auctioneers), not hobbyist
streamers. Pricing recommendation: **$59 one-time (Pro) / $129 (Studio, 3
machines)** — not a subscription, because the product's story is escaping a
subscription. Full analysis: `docs/BUSINESS.md`.

### Licensing model: offline, deliberately forgiving
A licence is a signed file verified entirely offline (Ed25519 signature). No
licence server ever needs to be online for a customer to go live — a
deliberate trade: a determined pirate can crack it, but a paying customer can
never be blocked by our outage minutes before their broadcast. 14-day trial
with clock-rollback resistance; 14-day grace after subscription expiry so a
failed card never kills a live show; coarse machine fingerprint so a docked
laptop doesn't trigger "wrong computer".

---

## 3. What was built (all in this repository)

~6,600 lines of TypeScript across `src/` and `test/`, 191 automated tests.

**The pipeline** (`src/main/pipeline/`) — one FFmpeg process per session:
camera opened once → mirrored/cropped to 9:16 once → split three ways:
1080×1920 @ 10 Mbps recording (MKV or crash-safe fragmented MP4),
720×1280 @ 3.5 Mbps live stream over RTMPS, and a small MJPEG preview.
Audio: resample → gain → sync-delay → rumble filter → noise suppression →
split to 160k record / 128k live / loudness meter.

**The amber button** — the signature feature — is FFmpeg's `fifo` muxer
configured with a ~10-second queue, drop-on-overflow, and unlimited automatic
reconnection. A weak uplink sheds packets and reconnects; it can never stall
the recording and never ends the broadcast. Only the user stops a session.

**Health intelligence** (`health.ts`) — distinguishes "your internet is weak"
from "your computer can't encode fast enough" (different fixes; the naive
version blames the router). Hysteresis prevents the button strobing.

**Device layer** (`src/main/devices/`) — parses FFmpeg's device listings on
Windows (DirectShow), macOS (AVFoundation) and Linux; capture-mode picker
ranks by *height* because that's what survives a 9:16 crop; warns when the
camera is too small for the output (the #1 quality complaint in this
category — a 1080p camera cropped vertical is only 608×1080).

**Safety** — sessions stop by asking FFmpeg to finalise (recordings always
playable, verified by test); closing the window mid-broadcast asks first;
settings written atomically; stream keys stored private and redacted from the
diagnostics export.

**Licensing** (`src/main/licensing/` + `scripts/license-tool.mjs`) — the
verification side ships in the app; the key-issuing tool is for the seller.
`npm run license keygen` once, store the private key forever, paste the
public key into `src/main/licensing/public-key.ts`. Until that's done, builds
run unlocked as development/evaluation copies.

**UI** (`src/renderer/`) — dark one-screen React app: 9:16 preview, one big
go-live button (green/amber/red), Sources / Framing / Audio / Stream / Record
panels, status bar with encoder + licence state.

**Verification** — 191 tests including integration tests that run the real
FFmpeg binary and check actual output files, resolutions and telemetry; a
headless smoke test that boots the real app and screenshots it; CI runs the
suite on Windows.

Four real bugs were found *by running* rather than reviewing, and fixed:
encoder-vs-network misattribution; odd output dimensions crashing the encoder
mid-broadcast; a silent startup hang when the OS lacks a Videos folder; a
CommonJS/ESM packaging mismatch that stopped the app executing at all.

---

## 4. Facts verified during the session vs. still open

**Verified (July 2026):** OBS native vertical multi-canvas (31.x+, websocket
canvases in 32.1); Ecamm macOS-only and its pricing; Facebook Live ingest is
RTMPS-only at `rtmps://live-api-s.facebook.com:443/rtmp/` with limits ~720p /
4000 kbps / 128 kbps AAC / 2s keyframes / 8h max (defaults sit inside these).

**Open — flagged honestly in the docs, not guessed:**
1. **How Facebook renders portrait RTMPS to viewers** (feed vs Reels). The
   owner's prototype streamed vertical successfully, but rendering/reach must
   be confirmed by a real test broadcast before marketing. This is the
   cheapest kill-test in the project — do it first.
2. **H.264/AAC patent-pool position** for a sold encoder app (Via LA /
   Via Licensing terms). Needs an hour of a lawyer's time before real revenue.
   The app minimises exposure by preferring hardware/OS encoders.
3. Current competitor pricing beyond Ecamm (vMix, PRISM, Streamlabs etc.) —
   listed in `docs/BUSINESS.md` as unverified.

---

## 5. The professional audit (done after the initial merge)

After the initial pull request was merged into `main`, the project was audited
role by role, as if each member of a professional team reviewed their own
domain. Verdicts, verified against the code rather than from memory:

- **Solid:** product vision fully realised; architecture documented and
  matching the code; engine-side testing strong; docs cross-checked; CI green.
- **Fixed immediately** (the follow-up "audit fixes" pull request):
  1. Sliders wrote settings.json on every tick of a drag → now debounced,
     with a flush before session start.
  2. Stream key was plaintext on disk → now encrypted with the OS keychain
     (Electron `safeStorage`), with graceful fallback and invalidation.
  3. Renderer now runs with `sandbox: true` (verified by the smoke test).
  4. CI's FFmpeg download pinned to a dated release — builds are reproducible.
- **Open, needs hardware or money (in priority order):**
  1. **Hardware test matrix** — the NVENC / Quick Sync / AMF / Media
     Foundation encoder paths and the real Facebook RTMPS path are written to
     spec but have never executed; only the x264 software path ever ran
     (no GPU or camera exists in the build environment). Needs one session on
     a real Windows machine with a camera. **Top priority.**
  2. No macOS build has ever been compiled (no mac CI job).
  3. No renderer/React component tests; no accessibility audit.
  4. No app icon/logo/brand — the installer carries the default Electron
     icon; "Vertical Live" has had no trademark search.
  5. Lawyer items: EULA/refund/privacy documents, patent position, and a
     review of Facebook's platform terms for third-party streaming tools.
  6. No end-user help (e.g. "how to get your Facebook stream key" with
     screenshots) — all docs are developer/owner-facing.
  7. Marketing: landing page and the demand test — designed, not executed.

## 6. Where things stand (26 July 2026, after the audit)

- **Repository:** `wag-spec/videovert` on GitHub. `main` contains the entire
  initial project (initial PR merged by the owner's instruction).
- **The audit-fixes pull request (#3)** carries the four fixes above plus this
  document update; CI was green on it at the time of writing. If it is not
  merged yet, merging it is the first step on resume.
- **CI** (`.github/workflows/windows-build.yml`) builds an unsigned Windows
  `setup.exe` on every push and runs the test suite on Windows. Download:
  repo → Actions → newest green run → Artifacts → `VerticalLive-windows-setup`
  (requires GitHub login; artifacts expire after ~90 days, a fresh push
  rebuilds one). The bundled FFmpeg in CI builds is a GPL build, which the app
  detects and treats as an unlocked evaluation copy — fine for testing,
  **not sellable**.
- **Quality state:** 191/191 tests passing, TypeScript strict clean, headless
  smoke test green with the sandbox enabled.

## 7. What happens next (in order)

1. **Merge the audit-fixes pull request** if it is still open.
2. **Download the installer** from the Actions artifacts, install on any
   Windows PC with a camera, and go live to Facebook once (privacy "Only
   me"). While live, kill the network for a few seconds — watch the button go
   amber and recover. Then check on a phone how the vertical stream renders
   to viewers. This answers open question #1.
3. **Validate demand before spending more** (`docs/BUSINESS.md` §3): a landing
   page with a real price and ~$200 of traffic into Facebook live-selling and
   church-tech groups. If nobody clicks Buy, stop; the code keeps.
4. **To actually sell** (`docs/SHIPPING.md` has the full checklist):
   generate the licence keypair; swap in an LGPL FFmpeg; buy Windows code
   signing; set up Paddle or Lemon Squeezy; write EULA/refund/privacy pages.
5. **Differentiators worth building next** (`docs/BUSINESS.md` §9):
   auto-reframe subject tracking is the one people would genuinely pay for;
   then live-selling overlays; then true adaptive bitrate.

## 8. Map of every document

| File | Contents |
| --- | --- |
| `README.md` | What the app is, how to run and test it |
| `docs/PROJECT-HISTORY.md` | This file — the complete record |
| `docs/DESIGN.md` | Architecture: every technical decision with reasoning |
| `docs/BUSINESS.md` | Market, competitors, buyers, pricing, risks, demand test |
| `docs/LICENSING.md` | Legal: GPL/LGPL analysis, codec/patent position, release checklist |
| `docs/SHIPPING.md` | Practical path to a sellable installer |
| `.github/workflows/windows-build.yml` | The automatic Windows installer build |
| `scripts/license-tool.mjs` | Seller-side licence key generator |
