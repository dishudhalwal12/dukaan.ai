# Dukaan.AI — Full SOP & Audit Report

**How the app actually works, end to end: WhatsApp chat → nearest store → shopkeeper → payment**
**Date:** 2026-12-09 · **Codebase:** `/Users/dishu/Downloads/dukan/dukaan.ai` · **Method:** line-by-line code audit of `src/` (shopkeeper POS), `whatsapp/` (bot + server), `mcp/` + `api/mcp.js` (AI-assistant ordering), `supabase/` (database), `src-tauri/` (Android/desktop shell). Every major claim below cites the file it was verified in. No live customer traffic was generated.

> **How to read this:** §1–§9 are the plain-English SOP (what happens, step by step). §10 is the operator runbook. §11–§13 are the technical audit annex (data, risks, README-vs-code differences). §14 is the prioritised fix list.

---

## 0. One-page verdict

| Question you asked | Answer |
|---|---|
| When a user chats on WhatsApp, what happens? | The bot **ignores everything until the customer sends exactly `/hey`**, then asks for a **location pin**, connects the customer to the **nearest shop within 5 km**, loads *that shop's* catalog, and takes the order in chat (AI proposes cart actions, code prices them from the real catalog). Customer replies **CONFIRM** → order is created, stamped to that shop's owner. Plain "hi", a cold pin, or a photo without caption get **silence**. |
| How does it connect to the nearest store? | Haversine distance from the customer's pin to every registered shop; nearest wins, ties broken by bigger catalog, then shop id. Shops without a valid owner id or coordinates are dropped (fail-closed). **No fall-through:** if the nearest shop's catalog is empty, the order dies — shop #2 is never tried. |
| What happens on the shopkeeper's side? | Order appears almost instantly (live stream + 2.5-second polling + phone push on Android), with a chime and a popup. Shopkeeper **swipes to accept** → stock is deducted → customer gets a WhatsApp message automatically. Then "At pickup" → "Delivered" buttons, each firing a WhatsApp message to the customer. |
| How is Unity working? | **It isn't — not really.** Unity (group wholesale deals) is a front-end mockup: 16 hard-coded demo deals, joins kept only in screen memory (lost when you switch tabs), no supplier, no payment, no delivery, no notification. Details in §7. |
| How is the "payment wall" working? | **There is no payment wall.** No subscription, no paywall, no payment gateway (no Razorpay/Stripe), no commission anywhere in the code. Orders are **Cash on Delivery by default on every channel**. At pickup the shopkeeper can show a UPI QR — but it pays **one hard-coded account for every shop**, and tapping "Done" completes the order with **zero payment verification**. Details in §8. |
| Is the core order loop real? | **Yes.** WhatsApp ordering, nearest-shop matching, shopkeeper dashboard/POS, catalog sync, sales numbers, and the MCP (ChatGPT/Claude) ordering channel are genuinely wired end-to-end to a real database. The gaps are in payments, Unity, hosting, and a few silent-failure edges — itemised in §12–§14. |

---

## 1. System at a glance

Dukaan.AI is **not one app**. It is four pieces that share one database:

```
                         ┌─────────────────────────────────────────────┐
                         │  Supabase (Postgres + Auth)                 │
                         │  business_profiles · products · orders      │
                         │  suppliers · customer_profiles/addresses    │
                         │  order_quotes · push tokens · preferences   │
                         │  Row-Level Security: owner sees only own rows│
                         └──────▲──────────────▲──────────────▲────────┘
                                │              │              │
        ┌───────────────────────┴──┐  ┌────────┴───────────────┴──────────────┐
        │ 1. WhatsApp bot          │  │ 2. MCP server (Vercel)                │
        │ whatsapp/  (port 5001)   │  │ mcp/ + api/mcp.js → /mcp              │
        │ ONE laptop, ONE linked   │  │ "Order from ChatGPT/Claude" front door│
        │ WhatsApp number (Baileys)│  │ OAuth 2.1, COD-only, price-locked     │
        │ + local JSON files       │  │ quotes (10 min)                       │
        └──────────┬───────────────┘  └─────────────┬─────────────────────────┘
                   │ orders + status                │ orders
        ┌──────────▼───────────────────────────────▼─────────────────────────┐
        │ 3. Shopkeeper POS app  (React web + Tauri Android shell = the APK) │
        │ src/  · 5 tabs: Dashboard · Sales · Orders · Catalog · Settings    │
        │ Live stream (SSE) + 2.5s poll + FCM push + chime + popup           │
        └────────────────────────────────────────────────────────────────────┘
                   ▲
        ┌──────────┴───────────────┐
        │ 4. Customer              │
        │ WhatsApp chat  OR        │
        │ AI assistant (MCP client)│
        └──────────────────────────┘
```

* **WhatsApp bot** — an unofficial WhatsApp-Web client library (**Baileys**, `whatsapp/package.json`, `whatsapp/server.js:480-494`), *not* the official Meta Cloud API/Twilio. One process, one linked phone number for **all** shops (`whatsapp/server.js:143,476`), typically run on one laptop behind an ngrok tunnel (`vercel.json` build env points the web app at `https://aurelio-…ngrok-free.dev`).
* **Shopkeeper POS** — React app (`src/App.tsx`, 5 bottom tabs), shipped as web (Vercel) and as an Android APK via Tauri (`src-tauri/`, `identifier: ai.dukaan.pos`). The APK you already have is this shell.
* **MCP server** — a second ordering front door for AI assistants (ChatGPT, Claude, Cursor…), deployed as a Vercel function (`api/mcp.js` → `mcp/server.js`). Same shops, same orders table, stricter rules.
* **Supabase** — the single source of truth for shops/products/orders/customers; every table is owner-scoped with Row-Level Security and **no anonymous access** (`supabase/schema.sql:454-531`). The bot additionally keeps local JSON files (`whatsapp/store/*.json`) and mirrors orders up.

Languages: the **shopkeeper screen** works in 7 languages (English, Hindi, Urdu, Tamil, Punjabi, Gujarati, Kannada — `src/data/languages.ts:18-24`). The **WhatsApp bot replies in English only** (see §2.4) — an important correction to the README.

---

## 2. SOP — When a customer chats on WhatsApp

### 2.1 The exact journey (as implemented)

```
Customer WhatsApps the bot number
        │
        ▼
Sends exactly "/hey"          ── anything else first = SILENCE (stored, ignored)
        │                       whatsapp/dukanBot.js:115-136,181-183
        ▼
Bot: "Share your location pin" (random welcome template)   [no AI call]
        │                       whatsapp/dukanBot.js:1438-1441
        ▼
Customer: + → Location → Send current location
        │
        ▼
Bot matches NEAREST SHOP ≤5 km (§3), loads THAT shop's catalog,
acks: "Got it, {area}. You are connected to {shop} ({distance})…"
        │                       whatsapp/dukanBot.js:1470-1505
        ▼
Customer orders in free text: "2 maggi, 1 litre doodh bhej do"
        │  AI (LLM) proposes cart actions → code validates every item
        │  against the shop's real catalog, prices from catalog,
        │  drops unknown items, asks either/or if variant is ambiguous
        ▼
Bot shows cart footer: items, total, address, "Reply CONFIRM…"
        │
        ▼
Customer: CONFIRM  (or "haan", "bhej do", … deterministic words also work)
        │
        ▼
Order DKN-#### created, stamped to that shop's owner,
confirmation sent on WhatsApp, conversation wiped, order mirrored
to Supabase + phone push to shopkeeper + live dashboard popup
        │
        ▼
Shopkeeper accepts / ready / delivered → customer gets WhatsApp
message at each step (§4). Next order = start again from /hey + fresh pin.
```

### 2.2 Step-by-step mechanics

1. **Trigger gate (critical).** `shouldEngage = isBotTrigger(text) || session active || cart active`, where the trigger is a message starting with `/hey` and sessions/carts expire after **12 minutes idle** (`whatsapp/dukanBot.js:58-59,115-183`). A plain "hi bhaiya, maggi hai?" or a location pin sent cold is **silently ignored** — stored in `chats.json`/`messages.json`, never answered (`whatsapp/server.js:696-701`).
2. **`/hey` handshake (no AI spend).** Bot clears any old cart/history/location ("no stale address") and replies with a random welcome template asking for a pin (`whatsapp/dukanBot.js:192-200,1438-1441`, templates in `whatsapp/messages.js`). Text typed *with* `/hey` (e.g. `/hey 2 maggi`) is held and replayed into the AI after the pin arrives.
3. **While awaiting the pin**, any plain text gets the patient "how to share location" template — no AI call (`whatsapp/dukanBot.js:1508-1511`).
4. **Pin resolution.** Coordinates are read from the WhatsApp location message; if WhatsApp sent no street address, the bot reverse-geocodes via OpenStreetMap Nominatim (`whatsapp/locationFetcher.js:8-40`). The pin *is* the delivery address.
5. **Shop matching** (§3) — on success the shop's catalog is loaded **once and frozen** for the session; on failure the customer gets a refusal and the conversation is closed.
6. **Ordering chat.** Every engaged message refreshes the 12-minute session. Deterministic shortcuts first (no AI cost): exact confirm words with items in cart → order immediately; cancel words → cart + latest order cancelled (`whatsapp/dukanBot.js:1536-1573`). Everything else goes to the AI engine (§2.3).
7. **Cart truth is code, not the AI.** The LLM can only *propose* actions (`ADD_TO_CART`, `UPDATE_QTY`, `SET_ADDRESS`, `CONFIRM_ORDER`… tags). Deterministic gates then: resolve each item against the shop catalog (exact → fuzzy/Hinglish-aware matching), drop out-of-stock/unknown items with an "unavailable" note, ask an either/or question when variants are ambiguous (e.g. three Maggi listings at different prices), **never accept a quantity above stated stock is *not* checked on WhatsApp** (⚠️ gap, §12), and price everything from the catalog row — model-invented prices are discarded (`whatsapp/dukanBot.js:346-379,725-774,896-1047`).
8. **Quantity clarification — reality check.** Despite the README ("bot asks about quantity when unclear"), what is actually implemented is *variant* clarification. If quantity is omitted it **defaults to 1 everywhere** — no "how many?" question is deterministically asked (`whatsapp/dukanBot.js:358,748,1035`).
9. **Confirm → order.** All three creation paths (AI `CONFIRM_ORDER`, deterministic confirm word) funnel through one choke point that **stamps the matched shop's owner id and refuses to create an ownerless order** (`whatsapp/dukanBot.js:319-330`). Order fields: `DKN-<n>` id (first order `DKN-1001`), customer name/phone/JID, items with catalog prices, total, pin address + coordinates/maps link, status `PENDING`, notes hard-coded `Cash on Delivery` (`whatsapp/dukanOrders.js:55-120`). The local record is written to `whatsapp/store/orders.json`, then mirrored to Supabase `orders` (upsert on `(user_id, external_id)` — idempotent), FCM push fired, SSE broadcast (`whatsapp/server.js:722-743`, `whatsapp/dukanCloud.js:146-218`).
10. **Conversation is wiped** after ordering (`closeConversation`) — the next order needs a fresh `/hey` + pin. Likewise every **server restart wipes all in-flight carts/sessions** (`whatsapp/server.js:121-122`); placed orders survive, half-built carts do not.

### 2.3 Which AI does the chatting? (provider chain)

The bot calls providers **directly, sequentially, first success wins** (`whatsapp/dukanBot.js:1112-1241`):

| Order | Provider | Notes |
|---|---|---|
| 1 | OpenCode Go (`opencode.ai/zen/go`) | Env model (default `deepseek-v4.1-flash`) + fallbacks, 25 s each |
| 2 | Groq (chat) | 20 s |
| 3 | OpenRouter | `openrouter/free` default in the bot (not the README table), 25 s |
| 4 | Local SLM | Only if `LLM_BASE_URL` is set; otherwise skipped |

Worst case ≈ **2.5 minutes per reply** (×2 if the reply-quality retry fires), with no typing indicator. There is **no per-customer rate limit or daily quota on the WhatsApp path** — only the browser AI proxy is quota-capped (§11). The system prompt hard-codes the city as *"Jaipur, India"* regardless of the matched shop (`whatsapp/dukanBot.js:566`), caps history at 6 turns, and instructs English-only replies.

*Superseded note:* README still describes OpenRouter as the primary key needed — outdated; OpenCode Go is primary in code (stale comments at `dukanBot.js:1074,1417` still say otherwise).

### 2.4 Voice notes, photos, languages — what really happens

| Input | Reality |
|---|---|
| **Voice note** | Transcribed (Groq Whisper → local Whisper `tiny` fallback), then treated exactly like typed text (`whatsapp/server.js:612-624`, `whatsapp/audioTranscriber.js`). **Both paths force `language='en'`** — a Hindi voice note is transcribed *as English* by a tiny model, expect garbled item names. Worse: spoken "hey" doesn't trigger; the transcript must literally start with `/hey`. If transcription fails, the customer hears **nothing** (no "didn't catch that" reply). Transcription also blocks the message queue — no timeouts anywhere. |
| **Photo / bill image** | **Not handled on WhatsApp.** Only captions are read (as plain text). A photo of a handwritten list without caption = silence. The "bill photo" feature exists only as a button *inside the POS app* (§6.3). There is no OCR/vision call in the WhatsApp path. |
| **Typed Hinglish** | Works — prompt examples ("2 doodh bhej do") + Hinglish stopwords in catalog search (`whatsapp/dukanCatalog.js:138-149`). |
| **Replies** | **English only.** All bot templates are English; a reply-quality gate actively *rejects* Devanagari output and retries (`whatsapp/dukanBot.js:1099`). Voice/geocoding are also English-forced. The README claim that "the bot works in 7 languages" is **false for the bot** (true for the shopkeeper screen). |

---

## 3. SOP — How the nearest store is chosen

### 3.1 Where shop coordinates come from

* One shop = one row in `business_profiles` keyed by owner (`user_id UNIQUE`, `supabase/schema.sql:51-82`); there is no separate "stores" table.
* During onboarding (after store name + category) the app asks for GPS location with a **"Setup later"** escape (`src/screens/OnboardingFlow.tsx:120-128`). GPS is captured with accuracy + source (`gps`); if the device blocks GPS, an IP-based approximate fix (±10 km, source `ip_approximate`) is used instead (`src/utils/location.ts:128-216`).
* **Hard gate:** adding the *first product* is blocked until *some* location exists in local storage (`src/screens/CatalogScreen.tsx:146-156`) — even an IP-approximate one counts here.
* Editable later in Settings → Manage Store. ⚠️ **Manual lat/lng typing does not exist** — the DB enum has `'manual'` but no UI collects it; a shop that can never get GPS/IP is undiscoverable except via SQL.

### 3.2 The matching algorithm (identical philosophy, two implementations)

```
For every registered shop:
  skip if owner id missing/blank  OR  coordinates invalid
  distance = haversine(customer pin, shop pin)        [Earth R = 6371 km]
Sort:  distance ↑  →  catalog size ↓  →  shop id ↑   (stable tie-break)
Winner = first row, IF distance ≤ radius limit
        whatsapp/dukanShops.js:40-49,91-108,116-153
        mcp/geometry.js + SQL copy in 2026-11-01_mcp_nearby_search.sql
```

### 3.3 Radius — the two channels behave differently ⚠️

| | WhatsApp | MCP (AI assistants) |
|---|---|---|
| Limit | **One global env var** `DUKAN_MAX_DELIVERY_KM`, default **5 km**, **uncapped** (500 would pass) — `whatsapp/dukanShops.js:31-37` | **Per-shop setting** `delivery_radius_km`, default 5, **1–10 km** (DB CHECK + JS clamp) — `mcp/geometry.js:8-43` |
| Shopkeeper control | **None** — the Settings slider does not affect WhatsApp at all (UI admits this) | Settings → Online Store slider 1–10 km (`src/screens/OnlineStoreScreen.tsx:72-86`) |
| Paused shops (`orders_paused`) | **Ignored** — column never fetched; a shop paused for AI still gets WhatsApp orders | Excluded from discovery; quote/place hard-fail `shop_paused` (`mcp/tools.js:924,1036`) |
| `ip_approximate` shop pins | **Routable** — never filtered; a city-centroid pin (±10 km) can win matching at the wrong place | Excluded in SQL (`2026-11-01…:116,192`) |
| Tie-break id space | `shopId = user_id` (owner UUID) | `public_shop_id` (`shop_…`) — same equidistant pair can resolve to **different winners per channel** |

### 3.4 Edge cases

* **No shop in radius** → WhatsApp: "no store serving / nearest is X km away" + conversation closed; MCP distinguishes empty registry / no name-match / out-of-range with `nearest_km`.
* **Nearest shop catalog empty/unreadable (WhatsApp)** → refusal + closed. **Shop #2 is never tried** (`whatsapp/dukanBot.js:1475-1488`). On MCP the customer/model *chooses* from the ranked list (default 5, max 10).
* **Later pin changes** — a new pin mid-chat updates the remembered location but does **not** re-run matching; the order still goes to the originally matched shop.
* **Registry unreachable (WhatsApp)** → fail-closed refusal, never guesses a shop. Empty registry ≠ unreachable (distinct code paths, `whatsapp/dukanShops.js:171-179`).
* **Shop coordinates never expire** — `store_location_captured_at` is stored but never checked, so a relocated shop ranks at its old pin forever. (Customer location, by contrast, expires: 12 min on WhatsApp, 30 days on MCP.)
* **Scale ceiling (WhatsApp):** every handshake loads the *entire* shops table and tallies the *entire* products table in memory (`whatsapp/dukanCloud.js:72-88`) — PostgREST's 1,000-row cap silently truncates candidates. MCP fixed this with an indexed SQL nearby-search.

### 3.5 Owner stamping (how the order finds its shopkeeper)

WhatsApp: single choke point stamps `userId = matched shop's owner`; **no shop → no order** (`whatsapp/dukanBot.js:319-330`). Dev-only exception: `DUKAN_DEFAULT_OWNER_ID` fallback shop, only when Supabase is *unconfigured*. MCP: `quote_order` locks `shop_user_id` into the quote; `place_order` inserts the order from the locked quote — the AI model cannot re-target it (`mcp/tools.js:981-990`, `2026-10-31…:81-90`).

---

## 4. SOP — What happens at the shopkeeper's side

### 4.1 The order lands (three channels at once)

When an order is created, the shopkeeper app learns about it via **all** of these simultaneously (`src/hooks/useOrderSync.ts`, `whatsapp/server.js:722-743,998-1031`):

1. **Live stream (SSE)** — `GET /events` fetch-stream (to carry the login token), auto-reconnect every 3 s, owner-filtered server-side. Primary alert path.
2. **Polling fallback every 2.5 s** — fetches bot orders + latest 50 cloud orders, de-duplicates. The first poll after opening the app is "primed" silently so the old backlog doesn't pop up.
3. **Phone push (Android app only)** — Firebase FCM high-priority push with custom sound, deep-links to the Orders tab. Silently no-ops if the Firebase service-account file is missing on the server. **Web browser gets no closed-tab push** (no service worker/web-push exists) — only the in-app chime while the tab is open.

On discovery the app **[REAL]**: plays a synthesized doorbell chime, fires a device notification, raises the **New Order popup** (auto-opening modal), and prepends the order to the list. ⚠️ **Popup suppression quirk:** if the shopkeeper is on the Settings tab or another modal is open, chime/notification still fire but the popup is suppressed *for that order, forever* (`src/hooks/useOrderSync.ts:114-125,166-178`).

### 4.2 Accept → ready → delivered (the money loop)

Status vocabularies differ by channel and are mapped centrally (`src/utils/orderStatus.ts`): WhatsApp engine `PENDING → ACCEPTED → OUT_FOR_DELIVERY → DELIVERED` ↔ cloud/UI `NEW → PREPARING → READY_FOR_PICKUP → COMPLETED`; `REJECTED/CANCELLED` in both. Orders screen = 3 tabs: **New / Preparing / History**.

| Step | Shopkeeper does | System does |
|---|---|---|
| **Accept** | Drags the slider **>50%** in the popup (or order details) — touch/mouse, haptic buzz (`src/hooks/useSwipeToAccept.ts:86-112`) | Deducts stock per line; `POST /accept` → customer WhatsApp "accepted, packing…" message (`whatsapp/routes/dukanOrders.js:37-42,134-160`) |
| **60-second auto-reject** | Does nothing | The *popup/details modal* counts down 60 s while the order is NEW, then rejects it. ⚠️ **Client-only:** no server expiry. If the popup was suppressed (§4.1) or the app is closed, the order sits in NEW forever; the timer also starts at modal-open, not at order creation. |
| **Ready / At pickup** | Taps "At pickup" | `POST /ready` → customer WhatsApp "ready, please collect" + bot conversation closed. Same tap also opens the UPI QR modal (§8) |
| **Delivered** | Taps **Done** on the QR modal (or completes from list) | `POST /delivered` → customer WhatsApp "delivered". Order count enters sales. |
| **Reject** | Decline button, or 60 s timeout | `POST /reject` → WhatsApp "rejected" with reason. ⚠️ UI never sends a reason, so customer always gets default *"Item temporarily unavailable"* |
| **Customer cancels** | (no shopkeeper button exists) | Customer typing cancel words on WhatsApp cancels cart/latest order (`whatsapp/dukanOrders.js:154-167`); arrives silently via sync |

Guards: one transition at a time, final states immutable, illegal transitions → HTTP 409 (`src/App.tsx:241-276`, `whatsapp/dukanOrders.js:21-37`). **Stock asymmetry bugs (verified):** stock is deducted on accept and only restored if the *app itself* sets CANCELLED — so `PREPARING → REJECTED` never restores stock, and a customer-cancelled-while-preparing order never restores it locally either (`src/App.tsx:221-276`). There is no shopkeeper "cancel" button.

### 4.3 Customer status messages — exactly-once (mostly)

Two delivery paths send the canned WhatsApp messages (`accepted / atPickup / delivered / rejected`, 10–12 random variants each, `whatsapp/messages.js:191-253`):

* **Path A — POS actions** (above): send, then close the bot chat (for ready/delivered/reject).
* **Path B — cloud bridge:** the bot polls Supabase every **5 s** and diffs statuses, sending messages even if the POS was offline (`whatsapp/statusBridge.js`, `whatsapp/server.js:1001-1032`). `CANCELLED` deliberately sends **no** message.

A persistent tracker (`notified_statuses.json`) prevents repeats. Known loss modes: a notification that throws mid-send can be **permanently skipped** by the bridge (status already marked seen in memory), and transitions made while the bot was down are silently seeded on restart → no WhatsApp ever sent (§12, F16–F17).

---

## 5. SOP — The second front door: ordering from an AI assistant (MCP)

Besides WhatsApp, customers can order from ChatGPT/Claude/Cursor/etc. via the MCP endpoint `https://…/mcp` (`mcp/server.js`, `api/mcp.js`).

1. **Sign-in:** MCP client requests access → customer signs in with email/Google on Dukaan's consent page (`/oauth/consent`, isolated session so it can't clobber a merchant login) → Supabase issues an OAuth 2.1 token with scopes `dukan:read` / `dukan:write`. **Dukaan issues no tokens itself.**
2. **Tools the assistant can call:** `find_shops`, `get_shop`, `search_products`, `find_products_nearby`, `get/save_customer_profile`, `remember_location`, `list/save/delete_address`, `quote_order`, `place_order`, `get_order`, `list_orders`, `cancel_order` (`mcp/tools.js:264-1188`).
3. **Location resolution (5 tiers):** saved address → explicit coordinates → pincode/area geocoded (OSM Nominatim default, Google optional) → stored app location (discovery only, ≤30 days old) → hard error `location_required` (`mcp/tools.js:108-206`). Precision is honestly labelled: GPS fix = "street, needs exact address"; IP = "city".
4. **Quote before order:** `quote_order` prices **server-side from the shop's catalog (paise-exact)** — the model never supplies prices — checks per-shop radius, paused state, stock, and prohibited categories (tobacco/alcohol/Rx filtered — WhatsApp has no equivalent). The quote **locks prices for 10 minutes** (`order_quotes` table, request-hash idempotency).
5. **Confirm, then place:** assistant reads the bill + address back to the customer; only after human confirm does it call `place_order`, which atomically consumes the quote, re-validates stock/pause, and inserts the order with `channel='mcp'` (`mcp/tools.js:1012-1080`). **Payment method is COD-only by schema** (`z.enum(['COD'])`, `mcp/tools.js:910`).
6. **Merchant control:** Settings → Online Store & AI Orders → **Pause AI orders** (shop disappears from discovery, quote/place fail `shop_paused`) and the 1–10 km radius slider. Note: AI ordering **cannot be switched off** — the app force-repairs `mcp_enabled` back to `true` on every load/save (`src/screens/OnlineStoreScreen.tsx:24-46`); pause is the only off-switch.

---

## 6. SOP — Catalog, stock, suppliers, and the "bill photo"

### 6.1 Catalog CRUD [REAL]

* Add/edit/delete products (name, price, stock, unit, photo resized to 400 px) in Catalog tab; persisted to localStorage → Supabase `products` upsert `(user_id, external_id)` → bot catalog sync (owner-scoped) almost immediately (`src/contexts/ProductContext.tsx:178-204`, `whatsapp/routes/dukanOrders.js:51-59`).
* **There is no stock on/off toggle.** "Out of stock" = set stock to **0** in the form. Bot and MCP both treat `stock > 0` as orderable. Prices are stored as **text** (`"₹15"`) and re-parsed everywhere — the root of several channel divergences (§12).
* **First product is gated** on capturing store location (§3.1); edits are not.
* Every new shop (any business type) is seeded with the **same 12 hard-coded kirana items** (Maggi, Amul, Parle-G… `src/data/presetProducts.js:8-21`). The 4 business presets (Kirana / Fruits & Veg / Dairy / FMCG) only change a tab label and prompt strings; their `catalogSeed`s and the per-category AI catalog generation are **dead/commented-out code** — this is a grocery-only build (`src/data/businessPresets.ts`, `OnboardingFlow.tsx:426-516`).

### 6.2 Low stock & Upstock (supplier reorder) [REAL message, manual fulfilment]

* Threshold is hard-coded **< 10 units** (red in list; no per-product reorder point) — `src/screens/CatalogScreen.tsx:89-91`.
* Truck button → ensure store name → ensure **one** supplier (name + WhatsApp number, stored in Supabase `suppliers`) → opens a prefilled `wa.me/<supplier>` message listing low-stock items **with current stock but no reorder quantities** (`src/screens/CatalogScreen.tsx:226-243`, `src/components/UpstockMessageModal.tsx`).
* There is **no purchase order, no supplier reply handling**, and stock is **never auto-incremented on delivery** — the shopkeeper hand-edits quantities afterwards.

### 6.3 Bill photo / CSV / pasted-WhatsApp import ⚠️ records SALES, not stock

Dashboard **+** → Upload menu (`src/services/uploadService.ts`): photo of a bill (AI vision extraction), CSV file (grouped by `order_id`), or pasted WhatsApp text. All three create `COMPLETED` orders. **None of them touches catalog stock**, product ids are random, the customer is fabricated ("Walk-in Customer", random phone), payment forced COD, timestamp = now. It is a sales-recording shortcut — inventory must be corrected manually. (This is also the *only* place "bill photo" works; on WhatsApp it does nothing, §2.4.)

### 6.4 Dashboard / Sales / Insights numbers

* **Dashboard [REAL arithmetic]:** Today + This-month sales/orders computed in memory; rejected/cancelled excluded from value, still-NEW orders count toward order *count* only (`src/screens/DashboardScreen.tsx:70-139`). Bounded by what's loaded — cloud history beyond the latest 50 orders exists only if already local.
* **Sales tab [REAL]:** Today / Week / Month filters, total, count, avg order value, hand-rolled SVG chart, latest 5 transactions. No expenses/margin/profit/export; no server aggregation (`src/screens/SalesScreen.tsx:65-296`).
* **"Insights" on Dashboard [REAL AI]** — five streamed insights generated from **inventory lines only** (`name | price | stock`); no sales history is fed in despite the framing (`src/services/ai.ts:107-157`).
* **`InsightsScreen.tsx` [MOCK, dead code]** — fully hard-coded cards ("Cash Mismatch of ₹500 Detected"…) and **never routed/imported**; there is no Insights tab.

---

## 7. SOP — The Unity feature (group wholesale deals)

**What Unity presents as:** pooled buying — "Join forces with nearby retailers to unlock amazing bulk pricing!" (`src/components/UnityModal.tsx`, opened from a groups-icon button in the Catalog header). Each card shows a Unity (wholesale) price vs retail price, per-unit saving, claimed/target progress bar, participant count, a quantity input + Join button, category filter chips, and a confetti burst on joining. E.g. Maggi ₹85 vs ₹96, 120/500 packs claimed, 4 participants.

**What Unity actually is — a front-end mockup (verified):**

| Aspect | Reality |
|---|---|
| Deal data | **100% hard-coded.** All 16 deals are a static constant in `src/data/unityDeals.ts:3-228` with hot-linked Google/Picsum placeholder images, invented claimed-quantities and participant counts. |
| Backend | **None.** No API call, no Supabase table, no fetch anywhere — grep for `unity` hits only the type, the data file, the modal, and the catalog screen. |
| Joining | In-memory React state only (`src/screens/CatalogScreen.tsx:133-135,188-208`). Quantity capped at remaining target, progress bar bumps, confetti fires. **Nothing is persisted** — switching tabs unmounts the screen and every deal resets to seed values; your joins are forgotten. |
| Money | **No payment, no UPI call, no checkout, no order created.** |
| Fulfilment | When a deal hits target the UI says *"Deal Complete! You will be notified shortly"* — **no notification mechanism exists** and nothing fires. |
| Expiry / eligibility | No start/end dates, no supplier, no delivery terms, no MOQ, no location/category eligibility — all 16 deals shown to every shop (guest included). Several deals reference product ids (`prod1…`, `new_prod*`) that don't match the live starter catalog. |

**Verdict: Unity is a demo screen, not a working feature.** The roadmap to make it real is in §14 (R-9). Until then, do not promise shops pooled pricing through it.

---

## 8. SOP — Payments & the payment "wall"

### 8.1 Direct answer: there is no payment wall

Grep-verified across `src/ whatsapp/ mcp/ supabase/ api/`: **no Razorpay, no Stripe, no PayPal, no card checkout, no subscription/plan/premium/trial gating of any feature, and no commission anywhere.** The only "subscription" hits are Supabase auth-listener variables. Every functional gate in the app is operational (login, store-location-before-first-product, AI daily quota 150/10/1000-per-day, MCP pause switch), never commercial.

### 8.2 How money actually moves: COD is the system

```
WhatsApp order  ──notes hard-coded "Cash on Delivery"──►  payment_method = COD
MCP order       ──schema z.enum(['COD']) only─────────►  payment_method = COD
POS manual order──defaults COD────────────────────────►  payment_method = COD
        │
        ▼
Money changes hands at the door / pickup counter — OUTSIDE the software.
DB allows only COD | UPI (CHECK constraint, supabase/schema.sql:116).
Dukaan takes no cut, holds no funds, runs no refunds.
Terms page states it plainly: "Payment is cash on delivery. Dukaan does
not take payment up front, so there is no refund process."
```

### 8.3 The UPI QR at pickup — real QR, mock confirmation ⚠️

1. **Generation [REAL]:** `buildUpiQrUrl()` (`src/utils/upi.ts:12-24`) builds a standard `upi://pay` intent (payee, name, amount, transaction ref = order id, note) and renders it as an image **via the external service `api.qrserver.com`** — order id + amount leak to that third party, and QR display depends on its uptime.
2. **Payee [PROBLEM]:** one **hard-coded constant for the entire platform** — `STORE_UPI_ID = 'divyarth12@ybl'`, name "Dukan.AI Store" (`src/utils/upi.ts:2-3`). There is no per-shop UPI setting anywhere. **Every shop's QR pays the same personal-looking account.**
3. **Flow:** Preparing → "At pickup" sets `READY_FOR_PICKUP` *and opens the QR modal in the same tap* (`src/components/OrderDetailsModal.tsx:123-134`). Customer scans with any UPI app.
4. **Confirmation [MOCK]:** the only button is **Done**. Tapping it plays a 2.5-second confetti animation headed "Payment Successful!" and then completes the order (`src/components/UpiQrCodeModal.tsx:21-28,48`, `OrderDetailsModal.tsx:76-79`). **No API call, no amount/UTR check, no status poll.** Tapping Done with ₹0 paid completes the order identically. Any real verification is the shopkeeper glancing at their own UPI app — outside the software.
5. **Demo hazard:** the walkthrough demo reuses the same builder with a fake ₹580 order pointing at the same real VPA (`src/components/Walkthrough/VirtualDemoOrderCard.tsx:11`) — that demo QR is technically payable.

**Absent entirely:** payment verification/webhook (the only webhook is an n8n WhatsApp-message forwarder), settlement/split payouts, commission, refunds/disputes, reconciliation. The schema stores only `payment_method` text — per-shop payout reconstruction is impossible by design today.

**SOP for shopkeepers until this is fixed:** treat the QR modal as a display card only. Check your *own* UPI app/bank credit for the exact amount + order reference **before** tapping Done. Never tap Done on trust.

### 8.4 Payment truth table

| Element | Status |
|---|---|
| COD order-taking (WhatsApp / MCP / POS) | **REAL** — the default everywhere |
| UPI QR image generation | REAL (via third-party renderer) |
| UPI payee per shop | **ABSENT** — one hard-coded VPA for all shops |
| Payment confirmation on "Done" | **MOCK** — timer + confetti → COMPLETED |
| Gateway checkout / cards / wallets | ABSENT |
| Paywall / subscription / plans / commission / settlement / refunds | **ABSENT — none exists** |

---

## 9. Shopkeeper setup truths (onboarding & settings)

* **Signup/onboarding [REAL]:** Google or email sign-up (email-confirmation link works cross-device) → name → language (applied instantly) → store name/category → GPS location (skippable, enforced at first product) → short AI questionnaire (fallback questions paint first; AI may replace only the unanswered tail). Guest mode = fully local, no cloud (`src/hooks/useAuthLifecycle.ts`, `src/screens/OnboardingFlow.tsx:709-768`, `src/services/cloudSync.ts:502-572`).
* **Linking WhatsApp [NOT shopkeeper-facing] ⚠️:** the app contains QR/pairing client functions with **zero callers** (`src/services/whatsappService.ts:35-90`). There is no "link your number" screen. Pairing is an **operator action** against the server's single shared bot number (QR scan / pairing code, `/ops` console, §10). Customers message *that* number and send `/hey`. Catalog sync to the bot *is* per-shopkeeper and automatic.
* **Settings toggles [STUB]:** Sales/Inventory/AI-Insights/Promotions notification switches write localStorage keys that are **read nowhere** — they change nothing (`src/screens/settings/NotificationsScreen.tsx:21-40`). The OS notification-permission block is real (native only).
* **Storefront URL [MOCK]:** Manage Store shows a hard-coded `sunil-kirana.dukan.ai` for every shop; Online Store shows `sunil-kirana.dukaan.ai` (they disagree) and its "Create store" button merely flips a local boolean — there is **no public storefront** (`src/screens/settings/ManageStoreScreen.tsx:119-191`, `src/screens/OnlineStoreScreen.tsx:13,109-186`).
* **Walkthrough tour [DEMO, intentional]:** auto-shown once to new signups after 2026-10-20 who finished onboarding; its "virtual order" (with the playable demo QR, §8.3) is fake by design (`src/utils/walkthroughGate.js`, `src/App.tsx:297-347`).

---

## 10. Operator runbook (how the system is run today)

1. **Two processes:** bot/server on port **5001** (`cd whatsapp && npm start`) + web dashboard on **3000** (`npm run dev`); in dev, Vite proxies `/api` and `/events` to the bot. Config is one root `.env` (`.env.example` documents every key; `VITE_*` keys must never hold secrets — a build guard `scripts/check-secrets.mjs` fails the build if one leaks into `dist/`).
2. **Pairing the bot:** scan QR from terminal/`/ops` or generate a pairing code — operator-only and loopback-gated (`ENABLE_OPS_CONSOLE=1` + token file `.work/local-ops-token` for local ops endpoints, `whatsapp/server.js:226-280`). Session lives in `whatsapp/auth_info/` (~11k loose JSON key files, gitignored) — **back this up like a crown jewel; treat it as the business identity.** A `loggedOut` event wipes the whole directory → re-scan required.
3. **Hosting reality ⚠️:** production = the bot on **one laptop behind an ngrok tunnel** (README admits this; `vercel.json` even hard-codes the ephemeral tunnel hostname into the build + CSP). Laptop sleep/power/network/tunnel death kills WhatsApp ordering, POS bot APIs, SSE and the AI proxy simultaneously; only direct-to-Supabase POS sync and the Vercel MCP function survive. A Docker path exists (`docker-compose.yml`: bot + optional Caddy HTTPS profile for a VPS, 1 GB limit, volumes for `auth_info` + `store`) but is not the documented live setup.
4. **Restarts:** every bot restart wipes all carts/sessions/matched shops (placed orders persist in `store/orders.json` + Supabase). Expect in-flight WhatsApp conversations to break on restart.
5. **Tests:** 117 plain-Node test scripts (`npm test`, `cd whatsapp && npm test`, `npm run stress`, `npm run qa`) covering order status/polling/ownership, bot pipeline, MCP tools/security, secrets. They are the regression safety net — run them before any change to `whatsapp/`, `mcp/`, or status mapping.
6. **APK:** Tauri shell (`ai.dukaan.pos`, v0.1.0) — the current APK is **debug-signed** despite the `release` name; no signing identity configured in-repo (§12). Treat it as a test build until a keystore is wired.

---

## 11. Data, auth & sync map (annex)

**Tables (Supabase Postgres):** `business_profiles` (one per shop: profile, geo, `mcp_enabled`, `delivery_radius_km`, `orders_paused`, `public_shop_id`), `products` (owner-scoped, price TEXT, `stock ≥ 0`), `orders` (`payment_method COD|UPI`, status `NEW/PREPARING/READY_FOR_PICKUP/COMPLETED/REJECTED/CANCELLED`), `suppliers`, `merchant_preferences`, `device_sessions` (telemetry), `user_roles` (service-role only), `user_identities`; MCP adds `customer_profiles`, `customer_addresses`, `order_quotes` (10-min price lock), plus `user_push_tokens`/`admin_push_logs` (`supabase/schema.sql`, `supabase/migrations/`).

**Security posture (strong):** RLS enabled on every table, owner-only policies, **no anon/`user_id IS NULL` escape hatch**; write RPCs `REVOKE … FROM PUBLIC, anon, authenticated; GRANT TO service_role`; bot API fails closed (only `/api/status` public, operator tier `OPERATOR_USER_IDS` for shared-session routes); SSE redacts operator events for merchants; SSRF-hardened webhooks; security headers both stacks; secret-in-bundle build guard. **Soft spots:** Supabase tokens in `localStorage`; 5-second read-token cache (writes always re-verified); in-memory rate limits/quotas (reset on restart); localhost CORS carve-out in prod; the anon key + live ngrok hostname **committed in `vercel.json:8-11`** (publishable only while RLS holds — any RLS regression becomes a public leak).

**Auth:** merchant = email/password + Google OAuth + cross-device email-confirm (PKCE; isolated storage keys so merchant/customer sessions can't clobber each other); guest = no account, local-only. MCP customer = same Supabase sign-in on the consent page; Dukaan is resource server only. Bot API = Supabase Bearer verified live against `/auth/v1/user`. WhatsApp identity = the Baileys device session file.

**Sync reality:** browser ↔ Supabase direct upserts (RLS) + bot JSON files mirrored up. "Realtime" is homegrown: bot SSE + 2.5 s POS poll + 5 s bot cloud-bridge. **Supabase Realtime is not used anywhere.** Local JSON stores rewrite whole files synchronously with no atomic-rename — a kill mid-write can corrupt them (next load falls back to empty).

---

## 12. Risk register & failure catalogue (annex)

### 12.1 Prioritised risks

**P0 — fix before trusting with real multi-shop money/traffic**

| # | Risk | Evidence |
|---|---|---|
| R-P0-1 | **All UPI payments land in one hard-coded personal VPA** (`divyarth12@ybl`) for every shop; "Done" completes orders with no proof of payment | `src/utils/upi.ts:2`, `UpiQrCodeModal.tsx:21-28` |
| R-P0-2 | **Single-laptop bot = single point of failure** for WhatsApp ordering, POS APIs, SSE, AI proxy; ephemeral ngrok hostname baked into prod build/CSP will rot | `whatsapp/server.js:476,987`, `vercel.json:8-11,112` |
| R-P0-3 | **Service-role key is the master key** (verifies user tokens, bypasses RLS for reads + order RPC) — laptop/.env compromise = full multi-tenant bypass. Mitigated only by gitignore + bundle scan | `whatsapp/apiAuth.js:147`, `mcp/supabase.js:21-23` |
| R-P0-4 | **Baileys session files are plaintext identity** — folder leak = impersonation of the business number | `whatsapp/auth_info/` (~11k files) |
| R-P0-5 | **WhatsApp has no AI quota/rate limit** — any customer completing `/hey`+pin can burn provider spend indefinitely; worst-case ~5 min latency storms queue per customer | `whatsapp/dukanBot.js:1112-1241` |

**P1 — correctness / trust**

| # | Risk |
|---|---|
| R-P1-1 | No second-shop fall-through: nearest shop with empty catalog = dead order (§3.4) |
| R-P1-2 | WhatsApp quantity never checked vs stock (50× an item with stock 2 orders fine); MCP checks twice |
| R-P1-3 | Stock leaks: accept deducts, reject-after-accept and customer-cancel-while-preparing never restore (§4.2) |
| R-P1-4 | 60-second auto-reject is modal-bound and client-only; suppressed popup = order forgotten in NEW |
| R-P1-5 | Status-message loss modes: bridge seeds silently after downtime; mid-send throw can permanently skip a notification (§4.3) |
| R-P1-6 | Channel divergence: per-shop radius/pause/IP-pin exclusion apply to MCP only; WhatsApp tie-breaks differ; ₹0-priced rows orderable on WhatsApp but invisible on MCP |
| R-P1-7 | Catalog frozen per WhatsApp session; price/stock edits invisible until next `/hey` |
| R-P1-8 | Prohibited-category filter (tobacco/alcohol/Rx) exists on MCP only |
| R-P1-9 | Customer precise coordinates sent uncoarsened to Nominatim (+ Google if keyed) and shown raw to the customer's AI model in MCP transcripts |
| R-P1-10 | Voice: English-forced, tiny model, no failure reply, no timeouts; Hindi voice notes garble silently |

**P2 — hygiene / scale**

| # | Risk |
|---|---|
| R-P2-1 | Whole-table in-memory shop/product loads per WhatsApp handshake; 1,000-row truncation ceiling |
| R-P2-2 | JSON whole-file rewrites, no atomicity/locking; two bot processes would corrupt/collide (`DKN-` id = max-scan) |
| R-P2-3 | Inbound dedup is in-memory only; `@lid` vs `@s.whatsapp.net` forms can fork carts/queues |
| R-P2-4 | Mock surfaces presented as features: Unity, online storefront, InsightsScreen, settings toggles, preset `catalogSeed`s (§6–§9) |
| R-P2-5 | APK unsigned for distribution (debug-signed test build); no update channel |
| R-P2-6 | Hard-coded residue: "Jaipur" prompt city, `/Users/dishu/…/whisper` path, placeholder shop URLs, committed anon key + ngrok host |

### 12.2 Failure catalogue (what the customer/shopkeeper experiences)

| Trigger | Customer sees | State effect |
|---|---|---|
| Bot laptop asleep / tunnel down | Silence (no auto-reply possible) | Everything queues nowhere; POS cloud sync + MCP still work |
| Plain text or pin without `/hey` | Silence | Stored only |
| `/hey` then typing instead of pin | Location-howto loop | No AI spend; awaiting state persists |
| Pin >5 km / no shops / registry down | Refusal with reason | Conversation closed; nothing ordered (fail-closed) |
| Nearest shop catalog empty | "No items listed" | Closed; shop #2 never tried |
| Voice transcription fails / Hindi voice note | Silence / garbled-English reply | No retry prompt; catalog gate limits damage |
| Photo without caption | Silence | Caption-only handling |
| All AI providers down | Catalog list (items only) or generic line | No order possible that turn |
| Server restart mid-cart | Next messages ignored (needs fresh `/hey`+pin) | Placed orders safe; carts lost |
| Status change while bot down | Possibly **no WhatsApp ever** | Bridge seeds silently on boot |
| JSON write killed mid-save | — | Possible store corruption → empty fallbacks on load |

---

## 13. README claims vs code

| README says | Code reality |
|---|---|
| "Bot runs on one laptop at home… goes quiet when it sleeps" | **Accurate** — structural (§10) |
| Voice/text "in whatever language they speak"; bot in 7 languages | **Overstated/false for the bot** — voice forced English, replies English-only, Devanagari rejected; only Hinglish *typed input* is understood (§2.4) |
| Diagram: "Bot asks about quantity and address" | Misleading order: `/hey` → pin handshake comes *first*; address = pin; qty defaults to 1, clarification is variant-only (§2.1–2.2) |
| "Bill photo button… stock updates" | POS-only, and it records *sales*, not stock (§6.3); WhatsApp photos unsupported |
| "OpenRouter key if you want AI ordering" (+ model table) | Outdated: OpenCode Go is primary in code; bot OpenRouter default differs from proxy default (§2.3) |
| "Swipe to accept → customer confirmed… in under 15 minutes" | Message flow real (§4.3); the 15-minute SLA is template copy, enforced nowhere |
| "Link your WhatsApp number from Settings" | No such UI — operator-only pairing (§9) |

---

## 14. Recommendations (prioritised)

**Money & trust**
1. **R-1 Per-shop UPI ID setting** (Settings → Payments): store `upi_id`/`upi_name` on `business_profiles`; QR builder reads the *shop's* values, falls back to nothing (hide QR) — delete the global hard-coded VPA. Render QRs locally (bundle a QR library) instead of `api.qrserver.com`.
2. **R-2 Payment proof step:** before "Done" completes an order, require shopkeeper attestation *and* record it (`payment_attested_at`, UTR/reference entered optionally). Keep manual verification explicit in UI copy ("Confirm you received ₹X in your UPI app").
3. **R-3** Remove the playable demo QR: demo order must use a clearly fake VPA (`demo@upi` placeholder) or a non-payable rendering.

**Hosting & identity**
4. **R-4 Move the bot off the laptop:** managed VPS (`docker-compose.yml` + Caddy profile already exists) or, longer-term, the official WhatsApp Business (Meta Cloud) API — removes Baileys fragility, ban risk, and the sleep problem. Rotate the ngrok hostname out of `vercel.json` into env; remove the committed anon key from the repo (set in Vercel dashboard env instead).
5. **R-5** Encrypt/back up `auth_info/` off-box; add a startup health alert (bot down → operator WhatsApp/email).
6. **R-6** Sign the APK properly: configure a release keystore (upload key) in Tauri/Gradle; current artifact is debug-signed.

**Order-loop correctness**
7. **R-7** WhatsApp parity with MCP: check quantity ≤ stock at confirm; fall through to shop #2 when nearest catalog empty; re-match on new pin; re-validate catalog at order creation.
8. **R-8** Fix stock restoration (restore on reject-after-accept and on customer-cancel-during-preparing), move the 60 s auto-reject server-side (timestamp-based, channels independent), fix the bridge's mark-before-send loss mode, and honour a shopkeeper reject reason in the UI.

**Feature honesty**
9. **R-9 Unity — decide:** either build it for real (deals table + supplier + join/payment/fulfilment flow) or hide the button until then. Same for the storefront mock and settings toggles: wire them or remove them.
10. **R-10** Apply one radius/pause policy across channels (fetch `orders_paused` + per-shop radius in the WhatsApp registry, or document the split in Settings UI), exclude `ip_approximate` pins from WhatsApp matching, count only in-stock priced items in the catalog-size tie-break.

**Customer-experience gaps**
11. **R-11** Bot-side AI quota + per-customer rate limit (reuse the proxy limiter); typing indicator while providers run.
12. **R-12** Language truth-in-advertising: either enable Hinglish replies + `language` auto-detect for voice (Groq Whisper supports it — drop the forced `'en'` and the tiny local model), or correct the README/UI copy. Add a "couldn't hear that, please type your order" fallback for failed transcriptions.

---

## Appendix A — File map (where everything lives)

| Piece | Files |
|---|---|
| Shopkeeper POS (web/APK) | `src/App.tsx`, `src/screens/*`, `src/components/*` (incl. `UnityModal.tsx`, `UpiQrCodeModal.tsx`), `src/hooks/useOrderSync.ts`, `src/services/cloudSync.ts` |
| WhatsApp bot + server | `whatsapp/server.js` (routes, SSE, bridge), `whatsapp/dukanBot.js` (chat engine), `dukanShops.js` (matching), `dukanOrders.js`, `dukanCatalog.js`, `dukanCloud.js`, `locationFetcher.js`, `audioTranscriber.js`, `messages.js`, `statusBridge.js`, `pushNotifications.js`, `routes/*` |
| MCP (AI-assistant ordering) | `mcp/server.js`, `mcp/tools.js`, `mcp/geo.js`/`geometry.js`/`catalog.js`/`orderRules.js`, entry `api/mcp.js` |
| Database | `supabase/schema.sql`, `supabase/migrations/*` |
| Android/desktop shell | `src-tauri/` (Tauri; APK currently under `src-tauri/gen/android/…/app-arm64-release.apk`, debug-signed) |
| Tests | `whatsapp/test_*.js` (26), `scripts/test_*.js` + `test_mcp_*` (~91) |

## Appendix B — Order status mapping

| UI (POS) | WhatsApp engine | MCP/cloud | Meaning |
|---|---|---|---|
| `NEW` | `PENDING` | `NEW` | Waiting for shopkeeper |
| `PREPARING` | `ACCEPTED` | `PREPARING` | Accepted, packing (counts as sale) |
| `READY_FOR_PICKUP` | `OUT_FOR_DELIVERY` | `READY_FOR_PICKUP` | Ready at counter / partner at door |
| `COMPLETED` | `DELIVERED` | `COMPLETED` | Done (History) |
| `REJECTED` / `CANCELLED` | same | same | Dead (History); never counts as sale |

*End of report. Method note: "ABSENT" verdicts are stated only where grep across `src/ whatsapp/ mcp/ supabase/ api/` plus `package.json` returned no implementation; `.env` secret values were never read or printed.*






