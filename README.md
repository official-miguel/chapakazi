# Chapa Biz

A simple business ledger for small shops in Kenya. It replaces the notebook: sales, expenses, stock, and customer debts, in English and Swahili. It is an installable web app that works with no internet.

## What works today

Everything is saved on the device first, so it works with no internet. With an account it also backs up and syncs between phones.

- **Roles:** an owner with one or more businesses, and workers who each see one shop. PIN lock per person.
- **Cash book:** sales and expenses, a day-by-day list, and edits that keep the full history. Nothing is erased. Each entry starts with its item: type it and tap one of the suggestions (items in stock, often sold, or paid for before).
- **Stock:** items in any unit, stock that follows every sale, low-stock warnings. Buying prices are owner-only.
- **Debts:** goods given on debt to named customers, part-payments, debt-limit warnings, WhatsApp and SMS reminders.
- **Owner alerts:** quiet notes when a worker lowers an amount late, deletes late, or passes a credit limit.
- **Backup and sync:** owners sign in with email and password; workers link their own phone with an invite code. If two phones change the same record, the later phone time wins and both edits stay in the history.

- **Plans and payments:** owners pay by M-Pesa STK Push from inside the app. See [Plans and payments](#plans-and-payments-m-pesa-stk-push).
- **Smart product search and stock entry:** one search bar on every screen (typing with mistakes, photo, or voice), and adding stock from a photo plus a spoken or typed sentence. See [Smart search and stock entry](#smart-search-and-stock-entry).

## Run it

You need [Node.js](https://nodejs.org) 20 or newer.

```bash
npm --prefix app install
```

```bash
npm --prefix app run dev
```

Then open the address it prints (usually http://localhost:5173).

## Plans and payments (M-Pesa STK Push)

Owners pay for Chapa Biz inside the app: **More → Plan & payment**.

**Price** = base for the first shop + add-on for each extra shop. The prices live in the server table `ck_sub_prices`, and the super admin changes them in **Super admin → Plans → Prices**. The app only shows them. The amount charged is always worked out again on the server.

| Period | First shop | Each extra shop |
|---|---|---|
| Daily | KES 49 | KES 29 |
| Weekly | KES 299 | KES 179 |
| Monthly | KES 1,199 | KES 699 |

Plan names follow the shop count: Starter 1, Growth 2–3, Business 4–5, Enterprise 6+.

**Rules**
- Every owner gets a 14-day free trial, starting the first time their app checks their plan.
- Paying while time is left adds the new time on top of the current end date.
- Adding shops mid-plan charges only the add-on for the days left. Fewer shops take effect when the paid time ends. There are no refunds.
- When time runs out the app locks for the owner and their workers, and only the payment screen opens. This applies only to phones signed in to an account.
- The super admin can switch **Must pay** off for any owner (**Super admin → Plans → Accounts**). That owner then uses the app free and is never charged.
- A reminder shows in the app during the last 24 hours. There is no SMS, so it costs nothing.
- Safaricom may send the same result more than once. A payment is credited only once, and an M-Pesa receipt number can be used only once.

**How a payment flows**
1. The app calls the server function `ck-pay/start`. It works out the price, saves a payment row and asks Safaricom to show the PIN prompt.
2. Safaricom calls `ck-pay/callback/<secret>` with the result. The payment is marked paid, cancelled, timed out or failed, and the plan is extended.
3. Meanwhile the app checks `ck-pay/status` every 3 seconds. If Safaricom's answer is late, the server asks Safaricom directly (STK Query).

### Set up with the Daraja sandbox

1. Create a free account at [developer.safaricom.co.ke](https://developer.safaricom.co.ke). Create an app with **M-Pesa Express (Lipa Na M-Pesa Online)** and copy its **Consumer Key** and **Consumer Secret**.
2. On the portal's M-Pesa Express simulator, note the test short code **174379** and its **passkey**.
3. Apply the database changes in `supabase/migrations` in order. Plans need `0011_ck_subscriptions.sql` and `0012_ck_stk_settings.sql`.
4. Deploy the server function with login checks off, because Safaricom cannot sign in. The function checks logins itself.
   ```bash
   supabase functions deploy ck-pay --no-verify-jwt
   ```
5. In the app, signed in as super admin, open **Super admin → Settings**:
   - **Daraja keys:** choose *Sandbox* and paste the Consumer Key and Secret.
   - **Where plan payments go:** choose *Paybill*, enter `174379` and paste the passkey.

   None of these go in `app/.env`: that file ends up inside the app on every phone. They are saved encrypted in Supabase Vault, and only the server can read them.
6. To pay a test plan, use the sandbox test phone shown on the Daraja portal (or your own Safaricom number, if the portal allows it for your app).
7. Optional: run `supabase/tests/ck_subscriptions_test.sql` in the Supabase SQL editor. It checks prices, the trial, duplicate callbacks and free accounts, then undoes everything.

**Going live:** get your own Paybill or Till approved by Safaricom for M-Pesa Express. Then save the production keys, short code and passkey in the same two boxes, choosing *Production*. No code changes are needed.

**Trying the screens without a server** (development only): open the app with `?planDemo=1` for a pretend payment server, or `/platform?adminDemo=1` for Super admin with made-up rows. Use `=0` to switch either off. In plan practice mode, a phone number ending in 0 cancels, ending in 1 never answers, and anything else pays after about 6 seconds.

**Tests:** `npm --prefix app test` runs the price formula and the Safaricom message checks.

## Smart search and stock entry

### What it does

- **Search bar** (top of every screen): type an item's name, barcode, SKU, brand, category or another name the shop taught it. Spelling mistakes, words run together ("bluband"), Swahili names ("sukari") and spoken sizes ("sugar two kilo") all work. Results show photo, price and stock, with a **Sell** button that starts a sale. Arrow keys move, Enter sells, Esc closes. Recent searches are kept on the phone. No match: **Add as new product**.
- **Photo search** (camera icon): the phone shrinks the photo to 1024 px, then reads a barcode with the browser's own reader where there is one (Chrome on Android). An exact barcode match needs no AI call. Otherwise the photo goes to the `ck-ai` server function, a vision model names the products, and they are matched against the shop's items. The top 5 show with a "% sure". The seller confirms one, or taps **None of these, create new product**, which opens the new-item form already filled from the photo.
- **Voice search** (mic icon, EN/SW toggle): the browser's own speech recognition, free. Where a browser has none, it records up to 12 seconds and the server transcribes it (needs an account).
- **Add stock** (Stock → *Add stock: photo or voice*): say or type "50 pieces of Blue Band 250g at 180 each", or several items at once ("…, 20 kilo sugar buying 120 selling 150"), or take a photo with several products in it. Every line becomes an editable card. **Nothing is saved until you tap Save.** A price said without "buying" or "selling" asks which one it is.
- **Price help** on each card: the selling price now, the last buying price (owner only), the price history, and, if there is no selling price, a suggestion of *buying price + the shop's margin* with a **Use** button. It is never filled in on its own.
- **Audit trail:** every stock change records who, when, stock before and after, and the source (`manual`, `image` or `voice`). Every price change is kept in the price history (buying prices are owner-only, on the phone and on the server).
- **Roles:** owners and workers can add stock and selling prices (as before). Only owners see or set buying prices and the web estimate.

Search runs **on the phone** over its own copy of the items, so it works offline and costs nothing. That is why there is no server search index (pg_trgm). Image embeddings (CLIP + pgvector) are not used: they need a model server, and the vision model plus name matching is accurate enough for a shop's few hundred items.

### Set up

1. Apply the migration `supabase/migrations/0016_ck_smart_search.sql`, then run `supabase/tests/ck_smart_search_test.sql` in the SQL editor (it rolls itself back).
2. Deploy the function (it checks the login itself and needs it, so keep JWT verification on):

   ```bash
   supabase functions deploy ck-ai
   ```

3. Set the function secrets. Keys live only here, never in the app or its `.env`:

   | Secret | What it is | Default |
   |---|---|---|
   | `VISION_PROVIDER` | `anthropic` or `gemini` | `anthropic` |
   | `VISION_API_KEY` | API key for that provider. If unset, the Gemini key saved in Super admin is used with Gemini. | none |
   | `VISION_MODEL` | Model override | `claude-opus-5-5` (Anthropic), `gemini-2.5-flash` (Gemini) |
   | `STT_PROVIDER` | Speech-to-text backup: `openai` (Whisper) or `gemini` | `openai` if `STT_API_KEY` is set, else `gemini` |
   | `STT_API_KEY` | OpenAI key for Whisper | none |
   | `WEB_PRICE_ESTIMATE` | `on` to allow the web price estimate | off |
   | `AI_CAP_IDENTIFY`, `AI_CAP_TRANSCRIBE`, `AI_CAP_ESTIMATE` | Calls per login per day | 60, 100, 20 |

   ```bash
   supabase secrets set VISION_API_KEY=... VISION_PROVIDER=anthropic
   ```

### Security and privacy

- The function accepts only signed-in Chapa Biz logins and counts each call against a daily cap per login (`ck_ai_usage`, which phones cannot read).
- Photos must be JPEG, PNG or WebP, at most 1.5 MB, and the file's first bytes must match its type. Audio is capped at 2 MB.
- Photos and recordings are passed straight to the AI provider and **not stored** by Chapa Biz. Only a ~15 KB thumbnail is kept, and only if the seller saves it with an item. **More → Stock and prices → Keep item photos** turns that off and empties the shop's photos on every phone and on the server.
- The default margin for suggested prices is under **More → Stock and prices** (owner, one shop open). Default 25%.

### Web price estimate (off by default)

For an item the shop has never priced, the owner can look up a price **range** on the web. It is labelled "Estimate from the web, not verified", shows its sources, and only fills the selling-price box when the owner taps **Use**. It is saved only when they tap Save. To turn it on, set both:

- server: `supabase secrets set WEB_PRICE_ESTIMATE=on`
- app build: `VITE_WEB_PRICE_ESTIMATE=on` in `app/.env`, then rebuild.

### Cost notes (check current prices before going live)

- Typed search, barcode matches, browser speech recognition and the stock sentence reader cost nothing: they run on the phone with no AI.
- One photo with the default `claude-opus-5-5` at low effort is about 1,500 input and ~600 output tokens, roughly **US$0.02 (about KSh 2.50)**. Setting `VISION_MODEL=claude-haiku-5-5` costs far less per photo, with somewhat weaker label reading. The daily cap limits what one login can spend.
- The web estimate uses Claude's web search tool, billed per search on top of tokens (at most 3 searches per lookup).
- Whisper speech-to-text is billed per minute of audio; recordings are capped at 12 seconds.

## Where things are

| Path | What it holds |
|---|---|
| `app/src/screens` | One file per screen |
| `app/src/components` | Forms, sheets and list rows shared by screens |
| `app/src/db.ts` | The on-device database and what each record contains |
| `app/src/ledger.ts`, `stock.ts`, `customers.ts` | The rules for entries, stock and debts |
| `app/src/sync.ts`, `recompute.ts`, `account.ts` | Backup, sync between phones, and logins |
| `supabase/migrations` | The server tables and access rules (all named `ck_`) |
| `supabase/functions/ck-auth` | The server function that creates logins |
| `supabase/functions/ck-pay` | Plan payments: STK Push, status checks, Safaricom callback |
| `app/src/subscription` | Plan prices, talking to ck-pay, practice mode |
| `supabase/tests` | Database checks you can run in the SQL editor |
| `app/src/search` | Smart search: fuzzy matching, photo search, calls to ck-ai |
| `app/src/voice/stockPhrase.ts` | Reads "50 Blue Band 250g at 180 each" into a stock line |
| `app/src/pricing.ts`, `photos.ts` | Price help and suggestions; item photo keeping |
| `supabase/functions/ck-ai` | Vision, speech-to-text and web price estimate (AI keys live here) |
| `app/src/i18n.tsx` | Every word shown in the app, in English and Swahili |
| `app/src/theme.css` | Colours and sizes |
