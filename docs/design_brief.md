<!-- author: kodeholic (powered by Claude) -->
# OxLENS demo site — design brief

Hand-off for a visual redesign of the OxLENS demo site (homepage + demo screens).
The copy and the product facts below are fixed; the look, layout and motion are open.

## 1. Product in one line

OxLENS is an open-source Rust WebRTC SFU built for push-to-talk (PTT): radio-style floor control, multi-channel listening and video calls on the same mic, plus chat, recording and AI agents in one server.

Visitors are mostly on phones. The site is a live demo: every page except the home page connects to a real media server.

## 2. Brand

| Item | Value |
|---|---|
| Name | **OxLENS** (always this spelling — never "OxLens") |
| Logo | `~/repository/logos/oxlens_ci_rect_tight.png` (762×300, cropped) — the official CI mark: a crosshair "O", orange "x", white "LENS", and the hex caption `0x4C 0x45 0x4E 0x53` in teal. Other cuts: `oxlens_ci_banner_transparent.png` · `oxlens_ci_square_transparent.png`. Do not redraw the logo. |
| Colors from the logo | Orange `#C85A1E` · Teal `#3BDDE0` · Off-white `#EAEAEA` · Logo background `#1A1D23` |
| Theme | Dark only (current site uses `#14171C`-ish backgrounds) |
| Logo typefaces | Rajdhani (wordmark) · Share Tech Mono (hex caption) — use for accents only if helpful; body text should be a clean sans |
| Tone | Engineering-honest. Precise, calm, no hype. |

## 3. Pages to design

1. **Home** — desktop 1280 and mobile 375 artboards.
2. **Demo screens (UI kit)** — mobile 375 first, desktop 1280 second:
   - **Echo** — big PTT button, state line ("Listening · Talking · Playing back"), optional camera: two equal video tiles side by side (my camera · video returned through the SFU) with a simulcast layer table and an Auto / h / m / l picker under them.
   - **Radio (PTT)** — channel name, who is talking, my state (Listening · Requesting · Queued #n · Talking), big PTT button, half/full duplex switch, small video strip, "Invite" (link + QR).
   - **Meeting** — video grid (one tile shape: 3:4 on phones, 16:9 on desktop; portrait sources fit inside with a blurred copy behind), mic/camera toggles, camera switch, chat, invite.
   - **Stats strip + detail** (shared by all demos) — a one-line strip at the top of the demo area that never covers controls: connection marks (● Connected · ◐ Reconnecting · ○ Disconnected for Signaling and Media) and 2–3 verdict chips. Tap opens a detail section (flows below on phones, side panel on desktop) with: metric · measured value · official reference · source · verdict (Meets / Below / Not enough samples / No standard), plus one small chart per demo and a connection-event timeline.
3. **Demos list** and **Games** (link cards only; games are not built yet).

## 4. Home — fixed copy (use verbatim)

**Hero**
- Eyebrow: Open-source Rust SFU · AGPL-3.0
- Title: The WebRTC SFU built for push-to-talk.
- Subtitle: Standard floor control, multi-channel listening and video calls on the same mic — with chat, recording and AI agents in one server.
- Buttons: **Try the echo** (primary → `/demo/echo/`) · **GitHub** (secondary → https://github.com/kodeholic9/oxlens-sfu)
- Visual: open. A refined product visual (e.g. a radio screen) or none. The previous protocol sequence diagram was rejected as too plain/dated.

**Three differentiators (large cards right under the hero)**
1. Floor control inside the SFU — 3GPP TS 24.380 (MBCP) floor states, timers, queueing, pre-emption and permission flags run in the server. Floor messages travel over the WebRTC DataChannel, and the server holds back media from anyone without the floor.
2. Many channels, one talk button — Listen to several channels at once and switch the one you talk on — even when those channels are hosted on different servers.
3. Duplex switch without renegotiation — Move the same microphone between half-duplex push-to-talk and a full-duplex call. No SDP renegotiation, no republishing.

**Features (six, icon grid)**
- Conferencing — Simulcast (l/m/h) with temporal layers, TWCC and REMB bandwidth estimation, NACK/RTX and adaptive stream. Large rooms keep a fixed number of m-lines, so new participants don't grow everyone's SDP.
- Chat — Persistent room chat with catch-up history and unread counts. Store it in memory, SQLite or PostgreSQL.
- Distributed — Nodes form a cluster over oxmesh, and rooms are placed across nodes with rendezvous (HRW) hashing.
- AI agents — An AI agent joins a room, takes the floor and talks back. Your app connects to a single WebSocket server. The AI bridge itself is closed-source.
- Recording — Per-room audio and video recording to MCAP, exported to Ogg and MKV, plus a log of every push-to-talk burst.
- Integrations — Webhook events, access control and room status queries for your own backend.

**Demos** — cards: Echo (voice · video) · Radio · Meeting · link to Games.

**How it's built** — header line "No fork. No framework. Just Rust and resolve." then four points: Spec first (protocol, server and SDK specs are written before the code; the server has been regenerated from them) · Model-checked (TLA+ models run through TLC as a gate; all 18 deliberately seeded faults must be caught) · Three test layers (unit, headless bot end-to-end, live browser tests with Playwright) · Capacity regression gate (fan-out, meeting and push-to-talk load runs compared against a baseline). Footnote: Standard WebRTC underneath — ICE, DTLS-SRTP, RTP/RTCP and SCTP DataChannels.

**Platforms** — Web SDK (TypeScript · Apache-2.0) · Server-side Rust SDK (oxpeer · AGPL-3.0 — bots, recorders and AI agents join rooms as peers) · Android SDK (**Preview** badge — native Android client). No iOS.

**Numbers** — measured 2026-11-29 on a Raspberry Pi 4 (4 cores, 3.7 GiB, wired), OxLENS 3438226 (v1.13-60), clients on the same LAN, three runs each. Use these values exactly (ranges as given):
- Metrics band: PTT floor access p95 6–15 ms (vs 3GPP TS 22.179 KPI 1 target < 300 ms; client request → Floor Granted, excludes UI and mic) · Live broadcast 300 viewers per Pi (≈534 Mbps; 0% loss at 250, p95 29–39 ms) · Video meeting 40 participants in 8-person rooms (loss ≤ 0.013%) · Radio 300 listeners (4 channels × 75, loss 0–0.09%).
- Chat: 600 msg/s with response p99 ≤ 20 ms; ceiling ≈ 740 msg/s (SQLite on a RAM disk, 20 members, 100-byte messages).
- Versus LiveKit 1.13.11 and mediasoup 3.32.2 on the same Pi and browser rig (OxLENS · LiveKit · mediasoup): freeze while bandwidth is cut to 0.5 Mbit/s 0.7–1.2 s · 2.5–2.8 s · 2.4–7.3 s (OxLENS resolution during the cut is the lowest, 216–234p) · back to 720p after recovery 2–3 s · 26–33 s · 2–9 s · retransmission recovery at 10% loss 100% · 81–84% · 92–95% · first frame with four joining at once 745–852 ms · 1,546–1,564 ms · 415–419 ms · audio concealment under loss 31–35% · 5–6% · 30–32%.
- Show leads and trails in the same table with equal weight (OxLENS trails mediasoup on simultaneous join and LiveKit on audio concealment). Source lines name the tools only (oxcap, browser feature rig).

**Contact** — a "Contact" link in the top bar of every page, and a short Contact section above the footer: one line (e.g. "Questions, pilots or partnerships — get in touch.") and the address `kodeholic99@gmail.com` (mailto, also shown as text). No form, no other channels.

**Footer** — OxLENS · Server and oxpeer AGPL-3.0-only · Web SDK Apache-2.0 · GitHub · Contact.

## 5. Hard constraints

- No fake numbers, fake customer logos, testimonials, "trusted by" bands or usage counters.
- No superlatives ("world's first", "fastest", "best"). No comparison claims against other SFUs.
- Do not mention: TURN, iOS, video push-to-talk, server-to-server media relay, "MBCP over UDP", WebSocket fallback.
- English only. Industry-standard terms (PTT, floor, simulcast, SFU, jitter, RTT…); no internal jargon.
- Mobile first: 375 px wide with 16 px side gutters, no horizontal scroll; thumb-sized PTT button.
- Demo controls must never be covered by stats, sheets or banners.
- Fast first paint: home page today is ~60 KB (HTML + CSS + logo). Keep it light — inline SVG icons, no heavy images, no large UI libraries. Motion must respect `prefers-reduced-motion`.
- Accessibility: AA contrast on dark, visible focus, real buttons.

## 6. Current state (for reference)

- Live local build: https://192.168.0.25:5590 (LAN only) · source `oxlens-demo` (`site/index.html`, `site/src/home.css`, `site/src/demo/*`, `site/src/dash/*`).
- What works and must stay: echo (voice, optional camera with simulcast layers), radio (floor, duplex switch, video strip, echo bot), meeting (simulcast grid, chat, invite QR), stats strip with official-standard verdicts and connection state.
