# Place an LGPL FFmpeg build here

The app looks for `ffmpeg` (or `ffmpeg.exe`) in this folder when packaged.

It must be an **LGPL** build — one configured *without* `--enable-gpl` and
without libx264/libx265. Shipping a GPL build would place the entire
application under the GPL.

`npm run smoke` prints `gplBuild`. It must be `false` in a release build.

See ../../docs/SHIPPING.md for a working configure line.
