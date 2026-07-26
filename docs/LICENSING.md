# Third-party licensing and codec obligations

This product is sold as closed-source software. That constrains what may be
linked into it. This document records the reasoning so it is not re-litigated,
and so nothing GPL wanders into a release build by accident.

**This is engineering analysis, not legal advice.** The items marked ⚠️ are
worth a lawyer's hour before you take money.

---

## Summary

| Component | Licence | Verdict |
| --- | --- | --- |
| FFmpeg, LGPL build | LGPL-2.1+ | ✅ ship, dynamically linked, with notices |
| FFmpeg, GPL build (`--enable-gpl`) | GPL-2.0+ | ❌ never ship |
| libx264 | GPL-2.0+ | ❌ never ship (dev only) |
| libx265, libfdk-aac | GPL / non-redistributable | ❌ never ship |
| FFmpeg native AAC encoder | LGPL | ✅ used for all audio |
| h264_nvenc / qsv / amf / videotoolbox | vendor SDK, redistributable runtime | ✅ preferred |
| h264_mf (Media Foundation) | part of Windows | ✅ software fallback |
| RNNoise model (`arnndn`) | BSD-3-Clause | ✅ ship with attribution |
| Electron / Chromium / Node | MIT / BSD | ✅ |
| React | MIT | ✅ |

---

## Why not libobs

`libobs` is **GPL-2.0-or-later**. Linking it into this application would make
the application GPLv2 — source to every customer, and redistribution rights for
every customer. Incompatible with the business model. See
[DESIGN.md](DESIGN.md) for the alternatives considered.

You also may not use the OBS name or logo to market a derived product.

---

## FFmpeg: which build

FFmpeg is LGPL-2.1+ **by default**. It becomes GPL when configured with
`--enable-gpl`, which is required by GPL-licensed components — most relevantly
**libx264** and **libx265**.

The `ffmpeg-static` npm package used in development is a **GPL build** (its
configuration includes `--enable-gpl --enable-libx264`). It must not be shipped.

The app defends against this in two places:

- `probeFfmpeg()` reads the build configuration and sets a `gpl` flag, surfaced
  in the diagnostics bundle and the environment info.
- `selectEncoder()` refuses to auto-select any encoder marked `restricted`
  (currently `libx264`) unless explicitly allowed, which happens only in
  development builds and in evaluation builds that bundle a GPL FFmpeg — a
  build the `gplBuild` flag already bars from release.

### LGPL obligations when shipping FFmpeg

Satisfied by:

1. **Dynamic linking.** Ship FFmpeg as separate `.dll`/`.dylib` files or as a
   separate `ffmpeg` executable — this app invokes it as a child process, which
   is the cleanest possible arrangement.
2. **Notice.** Include the LGPL text and a statement that the product uses
   FFmpeg, in an About box and in the installer.
3. **Source availability.** Publish the exact FFmpeg source and the
   `configure` line used, or link to it.
4. **Relinking.** Because FFmpeg is a separate binary the user can replace, this
   is inherently satisfied.

Build guidance in [SHIPPING.md](SHIPPING.md).

---

## Video encoding

Software x264 is off the table, so encoding uses, in priority order:

1. **h264_nvenc** — NVIDIA. Encoding happens on dedicated silicon.
2. **h264_videotoolbox** — Apple.
3. **h264_qsv** — Intel Quick Sync.
4. **h264_amf** — AMD.
5. **h264_mf** — Windows Media Foundation. Always present on Windows, slower and
   softer, but the H.264 implementation belongs to the OS.

This ordering is not only about speed. It also means the H.264 *implementation*
is supplied by the GPU vendor or the operating system rather than by us.

⚠️ **H.264 patent licensing is separate from software licensing.** Via LA
(formerly MPEG LA) administers the AVC/H.264 patent pool, and there have
historically been royalties on encoder *products*, with thresholds that exempt
small volumes. Using a hardware or OS encoder is widely understood to shift that
burden to the component vendor, whose product is already licensed. **This
reasoning was not verified against current Via LA terms** — the research pass
intended to check it was blocked. Before taking significant revenue, confirm:

- current AVC royalty rates and any small-volume exemption
- whether shipping an app that drives an already-licensed hardware encoder
  triggers any obligation
- the equivalent question for AAC (Via Licensing / Sisvel)

For an indie at low volume the practical industry behaviour is that nobody
pays — but "everyone does it" is not a legal position, and you asked to build a
business.

---

## Audio encoding

FFmpeg's **native AAC encoder** is used for both outputs. It is LGPL, needs no
extra component, and is transparent enough at the 128–160 kbps this app targets.

**libfdk-aac** sounds marginally better but its licence forbids redistribution
in a binary product. Not used.

---

## Noise suppression

- **Light** — `afftdn`, FFmpeg's built-in spectral denoiser. LGPL, nothing to
  ship.
- **Strong** — `arnndn`, FFmpeg's built-in RNNoise filter. The *filter* is LGPL;
  it needs a **model file** at runtime. RNNoise and the community models are
  **BSD-3-Clause**, so they may be shipped with attribution. Place one at
  `resources/rnnoise/speech.rnnn`.

If no model is present the app falls back to more aggressive `afftdn` rather
than silently doing nothing — covered by a test.

**NVIDIA Broadcast / Maxine** and **Krisp** sound better still, but both carry
redistribution terms that need negotiating. Not used.

---

## Attribution to ship

`resources/licenses/` should contain, and the installer should present:

- `LGPL-2.1.txt` and the FFmpeg notice, with the source URL and configure line
- RNNoise BSD-3-Clause notice and model attribution
- Electron, Chromium, Node and React notices (generate with a tool such as
  `license-checker`)

An About box listing these is the normal way to satisfy this.

---

## Checklist before the first paid release

- [ ] `resources/ffmpeg/` contains an **LGPL** build; `probeFfmpeg().gpl` is false
- [ ] `ffmpeg-static` is a devDependency only and is excluded from the package
- [ ] No `libx264`/`libx265`/`libfdk-aac` in the shipped binary
- [ ] LGPL text, FFmpeg source URL and configure line included
- [ ] RNNoise attribution included if a model ships
- [ ] Licence public key replaced (a placeholder means every check fails)
- [ ] ⚠️ AVC/AAC patent position confirmed
- [ ] EULA, refund policy and privacy statement written
