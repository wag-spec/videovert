# Place an RNNoise model here

Name it `speech.rnnn`. It enables the "Strong" noise suppression setting, which
uses FFmpeg's `arnndn` filter.

RNNoise and the community models are BSD-3-Clause, so they may be shipped with
attribution — put the notice in ../licenses/.

Without a model the app falls back to more aggressive spectral denoising rather
than silently doing nothing.
