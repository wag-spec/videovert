# Shipping

What has to happen between "it runs on my machine" and "a stranger paid for it".

---

## 1. Supply an LGPL FFmpeg

The app looks for FFmpeg in this order:

1. `$VERTICALLIVE_FFMPEG` (an explicit override)
2. `resources/ffmpeg/ffmpeg[.exe]` inside the packaged app
3. the `ffmpeg-static` dev dependency — **GPL, development only**
4. `ffmpeg` on `PATH`

For a release you must place an LGPL build at `resources/ffmpeg/`. Verify with
`npm run smoke`, which prints `gplBuild`. It must be `false`.

A minimal LGPL configuration that covers everything this app uses:

```bash
./configure \
  --prefix=/output \
  --disable-static --enable-shared \
  --disable-gpl --disable-nonfree \
  --disable-doc --disable-ffplay \
  --enable-libmfx            `# Intel QSV, Windows` \
  --enable-nvenc             `# NVIDIA, Windows/Linux` \
  --enable-amf               `# AMD, Windows` \
  --enable-mediafoundation   `# Windows software fallback` \
  --enable-dxva2 --enable-d3d11va
```

Note the absence of `--enable-gpl` and `--enable-libx264`. On macOS substitute
`--enable-videotoolbox` and drop the Windows-specific flags.

Keep the exact source tarball and this configure line — the LGPL requires you to
be able to provide them. See [LICENSING.md](LICENSING.md).

---

## 2. electron-builder configuration

`electron-builder.yml` in the repo root packages `resources/` alongside the app
and excludes development-only files. Before your first build:

- Replace `appId` with your own reverse-DNS identifier.
- Set `publish` to your update feed, or leave it and ship without auto-update
  until you have one.
- Add real icons at `build/icon.ico` and `build/icon.icns`.

---

## 3. Code signing

**Windows.** An unsigned installer triggers SmartScreen, and conversion
collapses. Since June 2023 signing keys must be held in hardware or an approved
cloud service, so a cheap file-based certificate is no longer an option.

Routes, cheapest first:

- **Azure Trusted Signing** — least expensive if you qualify. ⚠️ **Check the
  eligibility criteria before budgeting**; there has been a requirement relating
  to how long the business entity has existed, which excludes brand-new
  companies. Confirm this yourself.
- **OV certificate** from SSL.com, Certum or similar, on a hardware token.
  Reputation with SmartScreen builds over time and downloads.
- **EV certificate** — most expensive, best immediate SmartScreen standing.

**macOS.** You need an Apple Developer account ($99/year), a Developer ID
certificate, and **notarisation**. Without notarisation Gatekeeper refuses to
open the app at all. `electron-builder` handles this given `APPLE_ID`,
`APPLE_APP_SPECIFIC_PASSWORD` and `APPLE_TEAM_ID`.

macOS also requires camera and microphone usage descriptions in `Info.plist`,
and the hardened runtime entitlements for both — already set in
`electron-builder.yml`.

---

## 4. Licence keys

```bash
node scripts/license-tool.mjs keygen
```

Run this **once**, ever. Store the private key where you will still have it in
five years — a password manager, plus an offline copy. Paste the public half
into `src/main/licensing/public-key.ts`.

If the placeholder public key ships, every licence check fails and the app runs
fully unlocked. `npm run smoke` reports which mode a build is in.

Issue a key:

```bash
VL_PRIVATE_KEY="$(cat private.pem)" node scripts/license-tool.mjs issue \
  --name "Jane Doe" --tier pro                 # perpetual, one machine
VL_PRIVATE_KEY="$(cat private.pem)" node scripts/license-tool.mjs issue \
  --name "Acme Church" --tier studio --seats 3 --days 365
```

Wire this to your store's webhook (Paddle, Lemon Squeezy) so purchases issue
keys automatically. Until volume justifies it, running it by hand is fine and
you will learn more from the emails.

---

## 5. Auto-update

`electron-updater` is a dependency but not yet wired up. When you are ready,
point `publish` at S3, GitHub Releases or a generic HTTP feed, and add the
updater call to the main process. Ship a manual "check for updates" first — an
auto-update that fires mid-broadcast is a serious bug, so gate any restart on
`session.isRunning()`.

---

## 6. Pre-release checklist

- [ ] `npm test` — all green, including integration tests
- [ ] `npm run typecheck`
- [ ] `npm run smoke` — `ok: true`, `gplBuild: false`
- [ ] LGPL FFmpeg in `resources/ffmpeg/`
- [ ] Licence public key replaced
- [ ] Icons, `appId` and product name set
- [ ] Windows build signed; macOS build signed **and notarised**
- [ ] Attribution files present, About box shows them
- [ ] Tested end to end against a real Facebook Live broadcast, on a real
      machine, with a real camera — including pulling the network cable mid
      stream to confirm the button goes amber and recovers
