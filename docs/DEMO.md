# 5-Minute Demo Run Sheet

Roles: **Mahmoud** drives the laptop (dashboard). Phones: **A = Hazem**, **B = Youssef**, **C = Karim**, **D = Mahmoud**.
Phone A = JSON-WS, Phone B = LMP (Settings → protocol), C and D any.
Accounts are pre-created (`npm run seed` with your names, see checklist).

## Timeline

| Time | Who | Action | What the TA should see / what we say |
|---|---|---|---|
| **0:00** | Mahmoud | Laptop shows terminal (QR + LAN URL) and `/dashboard` side by side. | "Server bound to 0.0.0.0, LAN IP + QR + mDNS. Dashboard is live over SSE." |
| **0:20** | all | Phones already logged in (opened from the bookmark). Pull up the chat list. | Dashboard: 4 connections, per-protocol bars (JSON-WS and LMP), client table with RTTs. |
| **0:40** | A → B | Direct chat: A sends "hi B", B replies. | Ticks on A: 🕓 → ✓ (stored/ACK) → ✓✓ (delivered) → blue ✓✓ (read). Messages/s rises on the dashboard. |
| **1:10** | C | Open the group "CSEN503 Team"; everyone sends one line. | Sender names/colours, member list with presence (ⓘ). Fan-out to 3 devices per message. |
| **1:40** | B | Settings → switch protocol LMP ↔ JSON-WS **mid-conversation**, send a message. | Badge changes; dashboard bars move; A (other protocol) receives it — "the core is protocol-agnostic". |
| **2:10** | D | **Airplane mode ON.** A and C send 3 messages to the group. D types a reply while offline. | D shows "Offline — 1 message queued" and 🕓 on its bubble. Dashboard: D disappears; presence "offline" for others. |
| **2:40** | D | **Airplane mode OFF.** | Within ~1 s: the 3 missed messages appear in order, no refresh; D's queued reply is sent (others receive it once). Dashboard: reconnects +1, "messages replayed by sync" +3. |
| **3:10** | C | **Kill the browser tab / swipe the app away** while A and B keep chatting. | A and B unaffected; dashboard: connection closed, socket error counter, presence offline. Reopen → history synced. |
| **3:40** | A | Chat info ⓘ → toggle 🔒 encryption → set passphrase "orange-42"; B enters the same passphrase (bar at the top). Send "secret". | B reads it; Key IDs match. Dashboard → **Stored messages**: `encrypted = yes`, `body = NULL`, only ciphertext. |
| **4:20** | Mahmoud | Dashboard tour: msgs/s, bytes/s charts, latency p50/p99, duplicates rejected, retransmissions, errors = 0. Optional: `npm run cli` on the laptop sends into the group over raw TCP. | "Third transport: LMP over a raw TCP byte stream, reassembled by our framer." |
| **4:50** | all | Done. Hand over the printed report. | |

**If something fails:** do not debug live. Switch to the backup step: A↔B on the laptop browser
(two browser windows at `http://localhost:8080`) + `npm run cli`, and show `npm test` output
(87 passing) and `npm run test:ui`.

## Pre-demo checklist (day before / 15 minutes before)

- [ ] All phones charged (> 60 %), Wi-Fi on, mobile data **off** (so airplane-mode test is clean).
- [ ] Bring our own **hotspot or travel router** — campus Wi-Fi may isolate clients. Test the hotspot path once at home.
- [ ] `git pull && npm install && npm test` on the demo laptop (all green).
- [ ] `npm run reset-db && SEED_USERS="name1,name2,name3,name4" npm run seed` (fresh DB with our names; password `demo1234`).
- [ ] `npm start` → note the IP; allow "node" in the firewall when prompted.
- [ ] On every phone: scan QR, log in, **bookmark / Add to Home Screen**; set Phone B to LMP.
- [ ] Laptop: disable sleep / screen lock (macOS: `caffeinate -d` in a terminal; Windows: power plan "never sleep"), plug in the charger, close VPNs.
- [ ] Open `/dashboard` in a browser window next to the terminal; zoom so the TA can read it.
- [ ] Practise the airplane-mode and protocol-switch steps once (they are the money shots).
- [ ] Phone near/far measurements done and `npm run bench:network && npm run report` re-run (see `docs/REPORT.md` §6.5).
- [ ] **Print `docs/REPORT.pdf`** (single-sided, 3 pages) — physical copy for the TA.
- [ ] Every member has read `docs/DEFENSE.md` and their reading list in `docs/TEAM.md`.
