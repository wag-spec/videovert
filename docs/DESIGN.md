# Design

## The decision that shapes everything: what is the engine?

The original plan was "use OBS as the engine". That was rejected. Here is the
reasoning, because it is the most expensive decision in the project to reverse.

### Option A — embed libobs

`libobs` and OBS Studio are **GPL-2.0-or-later**. Linking libobs into the
application makes the application GPLv2: source must be provided to every
customer, and every customer may then redistribute it freely. That does not
forbid charging money, but it removes the one-time-licence business model and
makes any licence check both trivially removable and legally removable.

Streamlabs is the precedent, and note what they actually do: they publish their
OBS fork and `obs-studio-node` under GPL, and monetise the *account* — cloud,
themes, subscription — not the binary. That is a viable model, but it is a
different company than the one this product is aiming at.

**Rejected.** Not compatible with selling a closed-source desktop application.

### Option B — drive a separately installed OBS over obs-websocket

Process separation is defensible: the user installs stock OBS, our closed app
controls it over the websocket protocol (bundled with OBS since v28; canvas
support landed in obs-websocket with OBS 32.1 in April 2026).

**Rejected**, for product reasons rather than legal ones:

- The user must install and maintain OBS, which destroys the "one button, no
  setup" premise that is the entire reason to buy this.
- Every OBS release can break us, and we cannot pin the version the user has.
- We inherit OBS's window, its crashes and its error messages, but get the
  support tickets.
- We would be a paid wrapper around a free program the user already installed —
  the weakest possible position to defend a price from.

### Option C — own pipeline on FFmpeg

**Chosen.** FFmpeg's LGPL build can be dynamically linked from a closed-source
application, and every codec we need is reachable without a GPL component (see
[LICENSING.md](LICENSING.md)). More importantly, FFmpeg gives exact control over
the output topology, which is the one thing this product actually needs to get
right.

The cost is that we own capture, sync and device handling ourselves. That is
several hundred lines of careful code — the modules under `src/main/pipeline`
and `src/main/devices` — and it is a price worth paying once.

---

## Pipeline topology

```
 input 0: camera  ──┐
                    │  [0:v] hflip? → crop → setpts? → split
                    │            ├──→ scale 1080x1920 → h264 10Mbps ──→ record.mkv
                    │            ├──→ scale  720x1280 → h264 3.5Mbps ─→ fifo → flv → rtmps://
                    │            └──→ scale  360x640  → mjpeg ────────→ stdout (preview)
                    │
 input 1: mic ──────┘  [1:a] aresample → volume? → adelay? → highpass? → denoise? → asplit
                                 ├──→ aac 160k → record
                                 ├──→ aac 128k → live
                                 └──→ ebur128 → stderr (meter)
```

Built by `src/main/pipeline/graph.ts` and `args.ts`.

### Why one process and one crop

Two FFmpeg processes each opening the camera does not work: most UVC webcams
allow exactly one open, and capture cards vary. Cropping once and splitting also
guarantees the recording and the broadcast are framed identically, which matters
because the local master is often the thing that gets edited and reposted.

### Why the `fifo` muxer is the whole feature

The requirement — "the button turns amber on a weak connection and holds on
without stopping" — is not a UI feature. It is a topology problem.

FFmpeg's RTMP output is blocking. If the socket backs up, the muxer blocks, the
filter graph stalls, and *both* outputs stop — the recording is collateral
damage of a network problem. That is unacceptable: the local file is precisely
what you fall back on when the broadcast was bad.

`-f fifo -fifo_format flv` fixes this at the right layer:

| option | value | why |
| --- | --- | --- |
| `queue_size` | 600 | ~10 s of slack at 30 fps + audio |
| `drop_pkts_on_overflow` | 1 | shed packets instead of blocking the encoder |
| `attempt_recovery` | 1 | reconnect internally, no process restart |
| `recovery_wait_time` | 1 | retry after one second |
| `restart_with_keyframe` | 1 | resume cleanly, no garbage frames |
| `max_recovery_attempts` | 0 | **unlimited** — only the user ends a session |

Confirmed present in FFmpeg 7.x; the app warns at startup if the muxer is
missing from the binary it found.

### A/V sync is one signed number

Positive delays audio (`adelay`), negative delays video (`setpts=PTS+n/TB`).
Only ever one side, so latency never accumulates. `aresample=async=1` handles
the underlying cause of drift, which is that the camera clock and the audio
device clock are independent and neither is exactly right.

### Telemetry

Three separate channels so nothing has to be untangled:

- **fd 3** — `-progress`, machine-readable `key=value` blocks: fps, bitrate,
  dropped frames, speed
- **stdout** — MJPEG preview frames
- **stderr** — logs, plus `ebur128` meter lines at 10 Hz

`framelog=info` is deliberate on the meter: `verbose` is suppressed at our log
level, which silently produces no meter at all. This cost an hour to find once
and is now covered by a test.

---

## Health: reporting is not acting

`src/main/pipeline/health.ts` decides the button colour. Two properties matter.

**It never stops anything.** There is no code path from congestion to stopping.
A test hammers it with 500 rounds of overflow and 0.3× speed and asserts the
state is `degraded`, never `failed`.

**It distinguishes the uplink from the CPU.** This was found by an integration
test: writing to a local file with no network at all, health went amber because
two simultaneous software encodes could not hit realtime. The naive
implementation would have told the user their internet was weak and sent them to
reboot a router that was working perfectly.

| evidence | attributed to | message |
| --- | --- | --- |
| `FIFO queue full` | network | "Uplink too slow — dropping packets to stay connected" |
| `Recovery attempt #N` | network | "Connection lost — reconnecting" |
| `speed < 0.95`, no overflow | encoder | "Encoding slower than realtime — try a hardware encoder" |
| rising `drop_frames`, no overflow | encoder | "This machine cannot encode fast enough" |

Clear network evidence always wins over the ambiguous realtime signal, because a
stalled uplink also drags `speed` down.

Hysteresis in both directions (3 bad samples to degrade, 5 clean to recover,
plus a 4 s hold after an overflow) stops the indicator strobing on a marginal
connection, which is worse than useless to someone presenting.

---

## Stopping safely

The supervisor stops by writing `q` to FFmpeg's stdin and waiting, not by
killing the process. FFmpeg then flushes encoders and writes container indexes.
Killing instead can leave a recording without a usable index — the difference
between a file and a lost broadcast.

There is an 8 s timeout before a hard kill, and the default container is
Matroska specifically because it survives one. MP4 is written fragmented
(`+frag_keyframe+empty_moov+default_base_moof`) for the same reason.

An integration test records for four seconds, stops gracefully, and asserts the
resulting file reports a real duration.

Auto-restart exists but only fires when the capture itself dies — a camera
unplugged, a driver crash. Network trouble is absorbed inside FFmpeg and never
reaches that layer.

---

## Framing and the resolution trap

`computeCrop` takes the largest 9:16 rectangle that fits the source, divides by
zoom, positions it by normalised pan, and snaps everything to even numbers
because H.264 with yuv420p rejects odd dimensions and offsets.

The trap worth knowing: cropping keeps the source **height**. A 1920×1080 webcam
yields 608×1080, so a 1080×1920 recording is a 78% upscale. The app detects and
reports this, and the capture-mode picker ranks by height rather than pixel
count — a 1440×1080 mode genuinely beats 1920×816 here.

Output dimensions from settings are also snapped to even. That was a real bug:
an odd width reached the encoder and failed with `width not divisible by 2`
several seconds into a live session, which is the worst possible moment.

---

## Preview

The preview is a low-rate MJPEG branch on stdout, decoded in the renderer as a
Blob URL. It costs a few percent of one core and works identically on every GPU,
driver and remote-desktop session.

A shared D3D11 texture would be lower latency, but the preview exists for
framing, not for latency monitoring, and "works everywhere" beats "faster on the
hardware I happened to test".

---

## Process and security model

Electron with `contextIsolation: true`, `nodeIntegration: false` and
`sandbox: true` — the renderer runs inside the Chromium sandbox and everything
it can do is enumerated in `src/preload/index.ts`. A strict CSP is set in
`index.html`.

Electron was chosen over WPF/WinUI for one decisive reason: Ecamm Live — the
thing this is meant to replace — is macOS only. A Windows-only stack would have
locked out the platform the original problem lives on.

Secrets: stream keys are encrypted at rest with the OS keychain (Electron
`safeStorage` — DPAPI on Windows, Keychain on macOS), stored with mode `0600`,
written atomically, and redacted from the diagnostics bundle, which is a file
explicitly designed to be emailed to support.

---

## What is deliberately not here

- **Scenes, overlays, transitions.** That is OBS's product. Adding them makes
  this a worse OBS.
- **Dynamic bitrate.** The fifo queue sheds packets instead. True adaptive
  bitrate needs a custom RTMP sender; see the roadmap.
- **Auto-reframe / face tracking.** The strongest premium feature available, and
  genuinely feasible, but it needs its own design pass.
- **Multistreaming.** One destination. Restream exists.
