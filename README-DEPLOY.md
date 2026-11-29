# Mushtaq & Sons Spin & Win — Standalone Deploy Guide

A plain Node.js server (no framework, no external packages — only
Node's built-in `http` and `node:sqlite`). It serves the prebuilt
game page and admin page from `public/` and implements the
`POST /actions` API against a local SQLite database.

- Game: `GET /` — 3-reel slot machine, Rs 100 per spin via Easypaisa
  **03204188091**, 11-digit TID, manual owner verification by default.
- Admin: `GET /admin.html` — separate page, PIN-gated, never linked
  from the game page. Give its URL only to the owner.
- Health check: `GET /health` returns `{"ok": true}`.
- The controlled winner system (1 product win per 1000 spins, 1 bonus
  per 100-spin block), free-spin credits, TID-to-WhatsApp binding and
  the 5-wrong-PIN = 10-minute lockout all run server-side.
- All 106 products are included (`public/assets/`, `catalog.js`).
  Player-facing text is English only, with no provider name
  anywhere the customer can see.

## Requirements

- Node.js **22.5 or newer** (the server uses built-in `node:sqlite`).
  Node 24 is recommended. Set `NODE_VERSION=24` on the host.
- A host that runs a long-lived Node process with a writable disk
  for the SQLite file (Render, Railway, Fly.io, a small VPS).
  A static-only host is not enough — the API and database must run.
- HTTPS on the final address (Shopify pages are HTTPS, so the
  iframe needs it too).

## Important: the database must survive restarts

The SQLite file holds every payment attempt, spin, free-spin balance
and the admin PIN. **On Render's free tier there is no persistent
disk**: the file is wiped whenever the service restarts or redeploys,
and all payment/spin records go with it. The free tier is fine for
testing and for the first go-live check, but for real paid play use
one of these:

- **Render, paid instance + persistent disk** (1 GB): add the disk,
  mount it at `/var/data`, set `DATABASE_PATH=/var/data/spin-and-win.db`.
- **Railway + a volume**: attach a volume at `/data`, set
  `DATABASE_PATH=/data/spin-and-win.db`.
- **A small VPS**: the file just lives on the server disk.

If the database is ever lost, the game still starts clean (fresh
round, no PIN — the setup code from migration 0004 works again), but
pending payments and spin history are gone. Back the file up before
any redeploy.

## Deploy on Render (free tier, for testing)

1. Push this folder to a GitHub repo (do not commit `data/`, `.env`,
   or the `TEST-NOTE-PRIVATE-DO-NOT-DEPLOY.md` file — delete the test
   note before pushing).
2. Render dashboard → **New → Web Service** → pick the repo.
3. Runtime: **Node**. Build command: `npm install`.
   Start command: `npm start`. Health check path: `/health`.
   (Or use the included `render.yaml` — Render reads it as a Blueprint.)
4. Environment variables: `NODE_VERSION=24`,
   `DATABASE_PATH=./data/spin-and-win.db`.
5. Deploy. Render gives an address like
   `https://mushtaq-spin-and-win.onrender.com`. Open it — the game
   must load. Note: on the free tier the service sleeps after
   inactivity, so the first load after a pause is slow.

## Deploy on Railway

1. Push this folder to a GitHub repo (same exclusions as above).
2. Railway → **New Project → Deploy from GitHub** → pick the repo.
3. Variables: `NODE_VERSION=24`,
   `DATABASE_PATH=/data/spin-and-win.db` (with a volume mounted at
   `/data`; without a volume use `./data/spin-and-win.db` and accept
   that redeploys wipe it).
4. Railway assigns a public domain. Open it and check the game loads.
5. Settings → Networking → **Generate Domain** if one is not assigned.

## Connect your own name: spin.mushtaqson.com

Customers must only ever see the Mushtaq name. Do this after the
first successful deploy:

1. In the hosting dashboard, add the custom domain
   `spin.mushtaqson.com` to the service.
2. The dashboard shows a target address (a CNAME value). In the DNS
   settings for `mushtaqson.com`, add a **CNAME record**:
   name/host `spin`, value/target = the address from step 1.
3. Wait for the certificate to become active (usually minutes, can
   take up to an hour). Then open `https://spin.mushtaqson.com/` —
   the game must load there, with no provider name visible.
4. Only now use the Shopify snippet — it already points at
   `https://spin.mushtaqson.com/`.

## Put it on Shopify (mushtaqson.com)

1. Open `SHOPIFY-EMBED.html` and copy the iframe snippet. It already
   carries `https://spin.mushtaqson.com/` — nothing needs changing.
2. Shopify Admin → **Online Store → Pages → Add page**. Title:
   **Spin & Win**. In the content box click **Show HTML** (`<>`),
   paste the snippet, **Save**.
3. **Online Store → Navigation → Main menu → Add menu item**:
   name **Spin & Win**, link it to the page, Save.
4. The game's **View All Products** button already links to
   `https://mushtaqson.com/collections/all`.
5. If the game looks cut off at the bottom inside Shopify, raise the
   iframe height in the snippet (1500px → 1700px).

## First admin setup (owner only)

1. Open `https://spin.mushtaqson.com/admin.html`.
2. Enter the **one-time setup code** (delivered to the owner
   separately — it is not in this folder), then set a PIN
   (6–12 characters). The setup code works once and is then consumed.
3. After that, the PIN alone opens the admin panel.
4. If the setup code is lost, generate a new one on the server:
   `npm run generate-setup-code -- --db "$DATABASE_PATH"`
   It prints the new code once — give it to the owner privately.
   This only works before a PIN is set; once a PIN exists, the PIN
   is the only way in.

## Go-live test checklist (all must pass)

1. Open the Shopify **Spin & Win** page on a phone: machine, bulbs,
   lever and PAY button render; page is fast, no horizontal scroll.
2. Tap **PAY Rs 100 & PLAY** → the payment popup opens with the
   Easypaisa number **03204188091** and a working Copy Number button.
3. Submit a real Rs 100 payment's details (real TID) → the green
   "Payment received — waiting for verification" box appears.
4. In the admin page (PIN), the payment appears at the top of the
   Payment Verification queue with name, WhatsApp, email, address
   and TID.
5. Tap **Verify** → within about 6 seconds the player's popup closes
   by itself and the button becomes **SPIN NOW** — no refresh.
6. Tap **SPIN NOW** → the reels spin with sound and land on the
   correct message. The same TID now shows as used: submitting it
   again must be rejected with the "already been used" message.
7. Submit another payment and tap **Reject** in admin → the player
   sees the red "Payment not received" notice; that TID can never spin.
8. Submit the same TID from a *different* WhatsApp number → a clear
   error that the TID belongs to another number; status checks from
   the wrong number show nothing.
9. Force a bonus from the admin test controls (or win one naturally)
   → free-spin balance increases; **I have a FREE spin** plays a spin
   with no payment.
10. The admin winners list shows the winner's full details for
    dispatch; the totals update by Rs 100 per paid spin.
11. The player page shows no admin link, button or hint anywhere.
12. Turn the phone's internet off mid-visit → the offline banner
    appears, nothing goes blank, and the game recovers by itself when
    the connection returns. Reload while a payment is pending → the
    waiting watch is still there. Double-tap SUBMIT PAYMENT and
    SPIN NOW quickly → only one submission/spin happens.

## Files in this folder

- `server.js` — the whole server (static files + all actions).
- `db.js` — SQLite setup, migration runner, hashing helpers.
- `catalog.js` — the 106-product catalog (server copy).
- `public/` — the prebuilt game (`index.html`), admin page
  (`admin.html`) and assets (106 product photos, font, JS/CSS).
- `migrations/` — `0001`–`0006` applied in order at startup, once each.
- `scripts/generate-setup-code.js` — new one-time setup code, if needed.
- `SHOPIFY-EMBED.html` — iframe snippet for the Shopify page.
- `render.yaml` — Render Blueprint (free-tier compatible).
- `.env.example` — `PORT`, `DATABASE_PATH` (no setup-code value).

## Troubleshooting

- **"Admin PIN is not set yet"** — the PIN has never been set on this
  database. Open `/admin.html` and use the one-time setup code first.
- **"Wrong admin PIN" 5 times** — admin locks for 10 minutes. Wait,
  then try again. The lock is stored in the database, so restarting
  the server does not clear it.
- **Game loads but spins fail** — check the server logs for
  `POST /actions` errors, and confirm `DATABASE_PATH` points at a
  writable location (Render free tier: `./data/spin-and-win.db`).
- **Blank page in the Shopify iframe** — the game URL must be HTTPS
  and the custom domain's certificate must be active. Open the game
  URL directly first; if it loads there, re-check the iframe snippet.
- **Slow first load on Render free** — the service sleeps when idle;
  the first visit wakes it. This goes away on a paid instance.
