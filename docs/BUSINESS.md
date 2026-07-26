# Business notes

Written to be useful rather than encouraging. If you are going to spend months
on this, the uncomfortable parts are the valuable ones.

Facts below were checked in July 2026. Anything marked **unverified** is from
model knowledge and needs confirming before you rely on it — a research pass
intended to check these was blocked by a tooling failure, so the gaps are
flagged honestly rather than filled with plausible guesses.

---

## 1. The premise has a contradiction in it, and it matters

The stated motivation was to stop paying for Ecamm Live. **Ecamm Live is macOS
only** — the vendor states there is no Windows version and none planned. Pricing
is roughly **$20/month, or $16/month billed annually**, with a Pro tier around
$40/month. *(Verified July 2026, ecamm.com and vendor listings.)*

So either you are on a Mac and the Windows-only prototype is aimed at the wrong
platform, or Ecamm is not actually your competitor. Both readings change the
plan, which is why this app is built on Electron and ships to **both** Windows
and macOS. That was the single highest-leverage consequence of noticing this.

It is also worth saying plainly: if the real goal is escaping a $16–20/month
bill, building and *maintaining* this — code signing certificates, support, OS
and driver churn — costs more than a decade of that subscription. Building it to
**sell** is a different and defensible decision. Building it to save your own
subscription is not.

---

## 2. Your real competitor is free, and it shipped the feature

**OBS Studio 31.x and later support additional canvases natively, including
vertical output, at no cost.** OBS 30.2 introduced Multitrack Video; 31.1
broadened multi-canvas across platforms; 32.1 (April 2026) added canvas support
to obs-websocket. The **Aitum Vertical** plugin has offered a free second
vertical canvas with its own encoder, stream target and recording for years.
*(Verified July 2026.)*

Nearly every feature on the original list also already exists in stock OBS, free:

| Feature | Already in OBS? |
| --- | --- |
| Vertical canvas / output | Yes, native since 31.x |
| Automatic device detection | Yes |
| Audio meter | Yes |
| Per-source A/V sync offset in ms | Yes (Advanced Audio Properties) |
| Noise suppression (RNNoise/Speex) | Yes, since v23 |
| Simultaneous stream + record at different settings | Yes |
| Dynamic bitrate on congestion | Yes, since 24.0.1 |

**Do not price this as a technology product.** The encoding is not the value —
FFmpeg does the encoding, and OBS gives it away. The value is that a
non-technical person can go live vertically in three clicks without learning
what a canvas is.

That *can* be a real business. Simplicity genuinely sells to people whose job is
not streaming. But it is a UX and support product, and it must be marketed,
priced and staffed as one.

Other Windows competitors worth knowing, none of which the blocked research
covered properly: **PRISM Live Studio** (free, Naver, explicitly vertical-first
— likely your most dangerous competitor), **Streamlabs Desktop** (free + paid
tier), **vMix** (Windows-only, perpetual licence), **Wirecast**, **Restream
Studio**, **Melon**, **Castr**. *(Unverified — check current pricing yourself.)*

---

## 3. The highest-risk assumption, in one sentence

> People will pay for a simplified vertical Facebook streamer when OBS plus a
> free plugin already does it.

Everything else is downstream of that. Test it before writing more code:

1. A landing page with the real feature list, a real price, and a Buy button.
2. ~$200 of traffic aimed at Facebook live-selling groups and church-tech
   groups.
3. Count clicks on Buy.

If that number is zero, stop. The engineering in this repo is done and will
still be here. What you cannot recover is three months spent avoiding the
question.

---

## 4. Who actually pays

"Streamers" are close to the worst-paying software segment there is. They
standardised on free OBS, and the money in that category went to *services*
(Restream, Streamlabs Ultra, StreamElements) and *hardware* (Elgato) — not to
desktop binaries.

The people who pay for this exact workflow are **businesses using live video as
a sales channel**:

- **Facebook live-commerce sellers** — high volume in SE Asia (Philippines,
  Thailand, Vietnam), Brazil and parts of the US. Price-sensitive individually,
  but numerous, and every hour of downtime is lost revenue, which makes them
  buy tools. *(Market size unverified — worth checking before betting on it.)*
- **Churches** — often have a volunteer running A/V, a real budget, and an
  absolute need for "one button, no mistakes". Historically excellent software
  customers.
- **Real estate agents, auctioneers, small retailers** — same shape: live video
  is directly attached to revenue.

Note what these have in common: they are not hobbyists, they are not price
comparing against free OBS on features, and they value *not having to think*.
That is exactly what this product sells.

---

## 5. Pricing

Given the free competition, a subscription is hard to defend for a local desktop
tool with no cloud component. Suggested shape:

| Tier | Price | Contents |
| --- | --- | --- |
| Trial | free, 14 days | Everything, no watermark |
| **Pro** | **$59 one-time** | One machine, all features, one year of updates |
| **Studio** | **$129 one-time** | Three machines, priority support, updates |

Reasoning:

- **One-time, not subscription.** You are replacing a subscription people
  resent; charging a subscription to escape a subscription is a weak story.
  Sell updates-for-a-year instead, and renew at ~40% for another year.
- **No watermark, no time limit in the trial.** A watermark on a live broadcast
  is not a trial, it is a public humiliation, and nobody will risk it — so you
  learn nothing. A full 14-day trial converts better here.
- **Regional pricing matters** if SE Asia is a real segment. $59 is a lot in
  Manila. Paddle and Lemon Squeezy both support purchasing-power parity pricing;
  turn it on.

The licence implementation supports all of this already: perpetual or dated,
single or multi-seat, machine-bound or not.

---

## 6. Licensing implementation, and why it is deliberately weak

`src/main/licensing` verifies an **Ed25519-signed licence file entirely
offline**. No server contact is needed to start a broadcast.

This means a determined attacker can patch the check out. That is an accepted
trade. The alternative — an online check — means that on the day your licence
server has an outage, a customer standing in front of a live audience cannot go
live. That single incident costs more than every pirated copy combined.

Deliberate choices in the same spirit:

- **14-day grace period after expiry.** Cards fail. Broadcasts should not.
- **Coarse machine fingerprint.** Hashing a MAC address or disk serial generates
  a support ticket every time somebody docks a laptop. We hash slow-moving
  attributes and accept that a major hardware change looks like a new machine.
- **Trial rollback resistance without collateral damage.** A high-water mark of
  the latest time ever seen, so setting the clock back does not extend the
  trial, but changing timezone does not end it.
- **Unconfigured signing key = fully unlocked.** A development build should not
  pretend to be licensed software.

To issue keys:

```bash
node scripts/license-tool.mjs keygen                 # once, ever
VL_PRIVATE_KEY="$(cat key.pem)" node scripts/license-tool.mjs issue \
    --name "Jane Doe" --tier pro
```

Put the public half in `src/main/licensing/public-key.ts`. **If you lose the
private key you can never issue a licence to an existing customer again.**

---

## 7. Selling and shipping

- **Use a merchant of record** — Paddle or Lemon Squeezy — not raw Stripe. They
  handle VAT/GST/sales tax worldwide, which as a solo seller you otherwise owe
  in dozens of jurisdictions. They also carry the local payment methods that
  matter in Brazil and SE Asia. *(Current fee percentages unverified.)*
- **Code signing is not optional on Windows.** Unsigned installers get
  SmartScreen-blocked and your conversion rate collapses. Since June 2023
  private keys must live in hardware or an approved service; Azure Trusted
  Signing is the cheapest legitimate route if you qualify. **Check the
  eligibility rules — there has been a requirement around business age that
  excludes brand-new entities.** *(Unverified; confirm before budgeting.)*
- **Support load is the real cost.** A video app on Windows means camera
  drivers, GPU encoder quirks, and USB bandwidth problems. The built-in
  diagnostics export exists for exactly this: it captures devices, settings
  (stream key redacted), status and the recent engine log into one file a user
  can email you.

---

## 8. Facebook specifics you must confirm before launch

- **RTMPS only**; plain RTMP was retired. Endpoint
  `rtmps://live-api-s.facebook.com:443/rtmp/`.
- Meta publishes limits around **720p, ~4000 kbps video, 128 kbps AAC, 2 second
  keyframes, 8 hour maximum**. The defaults here (720×1280, 3500 kbps, 128 kbps,
  2 s) sit inside that with headroom.
- Meta's own guidance recommends **16:9** and warns that a ratio far from it may
  not be supported. Your prototype already streams vertical to Facebook
  successfully, so this works in practice — but **verify how portrait RTMPS
  ingest is actually rendered in feed versus Reels** before you market it. If
  Meta letterboxes or downranks it, that is a product-killing detail and it is
  cheap to check now.
- **Decide the auth model before touching onboarding UI.** Using the Live Video
  API to create broadcasts requires App Review, a business account and business
  verification, which solo developers routinely fail to obtain. The app
  currently takes a **pasted stream key**, which needs no review at all and is
  why onboarding is a single text field. Going the API route buys one-click
  go-live, titles and scheduling — and costs you a review process. Do not build
  both.

---

## 9. What would actually differentiate this

Feature parity with free OBS is not a business. If you want a defensible
product, the candidates in order:

1. **Auto-reframe / subject tracking.** Keep the presenter centred as they move.
   This is the feature people would genuinely pay for, no free OBS plugin does
   it well, and it is technically feasible.
2. **Live-selling overlays** — pinned product, price, order count. Aimed
   squarely at the segment that actually has money.
3. **True adaptive bitrate.** Shedding packets is the honest v1; smoothly
   dropping bitrate is better and needs a custom RTMP sender.
4. **A phone as a second camera.** Removes the capture-card purchase entirely.

Every one of these is a bigger differentiator than anything currently in the
feature list.
