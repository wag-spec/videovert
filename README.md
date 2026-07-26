# Vertical Live

Takes a landscape camera, crops it to vertical, and streams it to Facebook Live
while recording a higher-quality local master at the same time.

- **Stream** 720×1280 at 3.5 Mbps, AAC 128 kbps
- **Record** 1080×1920 at 10 Mbps, AAC 160 kbps
- **Both at once**, from a single camera open, with identical framing
- Automatic device detection, live audio meter, manual A/V sync, noise suppression
- A weak connection degrades the broadcast instead of ending it

Windows and macOS. No OBS installation, no plugins, no scenes to configure.

---

## Why this exists

OBS can do vertical output, but you have to know that multi-canvas exists, find
it, and set it up. vMix does it from the Standard edition upward. Ecamm Live
does it beautifully and is macOS only. All three assume you want a production
studio.

This assumes you want to point a camera at yourself, press one button, and be
live in vertical. That is the entire product.

Read [docs/BUSINESS.md](docs/BUSINESS.md) before building a company on this —
it contains an honest assessment of who competes with you and what that means
for pricing. Some of it is uncomfortable.

---

## Running it

```bash
npm install
npm run dev
```

`npm run dev` starts Electron with hot reload. In development the app runs
unlocked and will use whatever FFmpeg it can find, including the GPL
`ffmpeg-static` build — fine for development, **not shippable**. See
[docs/LICENSING.md](docs/LICENSING.md).

### Tests

```bash
npm test          # 191 tests, including real FFmpeg integration runs
npm run typecheck
npm run smoke     # boots the real app headless and asserts the UI mounted
```

The integration tests drive the actual production argument builder through a
real FFmpeg process using synthetic `lavfi` sources, so the graph, the encoder
settings, the muxers and the telemetry parsers are all verified without a camera
attached.

### Building installers

```bash
npm run dist:win
npm run dist:mac
```

You must supply an LGPL FFmpeg binary in `resources/ffmpeg/` first —
see [docs/SHIPPING.md](docs/SHIPPING.md).

---

## How it works

One FFmpeg process does everything:

```
camera ──┐
         ├─ crop to 9:16 ──┬─ scale 1080x1920 ─ encode ──────────── record.mkv
mic ─────┘                 ├─ scale  720x1280 ─ encode ─ fifo ───── rtmps://…
                           └─ scale  360x640  ─ mjpeg ───────────── preview
```

Three decisions carry most of the weight:

**One capture, one crop, then split.** The recording and the broadcast are
frame-identical, and the camera is only opened once — most USB webcams refuse a
second open, which is what breaks naive two-process designs.

**The broadcast leg is wrapped in FFmpeg's `fifo` muxer.** It runs the RTMP
muxer on its own thread behind a bounded queue. When the uplink stalls, the
queue absorbs it and then sheds packets rather than back-pressuring the filter
graph — so a bad connection cannot stall the *recording*. It also reconnects by
itself, indefinitely, resuming at the next keyframe. That single choice is the
entire "amber button" feature.

**Degradation is reported, never acted on.** Nothing in this codebase stops a
broadcast except the user. See `src/main/pipeline/health.ts`.

Full architecture in [docs/DESIGN.md](docs/DESIGN.md).

---

## A note on quality

Cropping 16:9 to 9:16 keeps the source *height* and throws away the sides. A
1080p webcam gives you 608×1080 after cropping — so a "1080×1920" recording from
a 1080p camera is really a 78% upscale, and it will look soft.

The app detects this and tells you. To get a genuine 1080×1920 master you need a
source at least 1920 pixels tall, which in practice means a 4K capture mode
(3840×2160 crops to 1215×2160, then downscales cleanly).

This is why the capture-mode picker ranks by height rather than by total pixels.

---

## Project layout

```
src/
  main/
    pipeline/     framing, filtergraph, encoders, telemetry, health, supervisor
    devices/      capture device and format enumeration per platform
    licensing/    offline Ed25519 licence verification, trial, fingerprint
    settings/     atomic settings persistence
    session.ts    turns settings into a running session
  preload/        the only bridge to the renderer
  renderer/       React UI
  shared/         types, constants and IPC contract
test/             unit tests plus real-FFmpeg integration tests
docs/             design, business, licensing and shipping notes
```
