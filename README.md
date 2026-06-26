# Promo Curator

A personal web app that pulls your Gmail broadcast mail — **Promotions, Updates and
Forums** (where newsletters like Service95 land), plus any senders you allowlist — scores
each email against a taste profile you control, and shows you a ranked **top‑N for the
day** on your phone. For borderline newsletters it can **follow the main link** to read
the actual article before scoring. It learns from what you star, read, archive, delete,
and thumb — no click‑tracking, no link rewriting.

It reads Gmail over **IMAP with an app password**, so there's no OAuth, no Google
"production" review, and no Workspace requirement. One Next.js app on Vercel.

---

## How it works

```
        ┌─────────────── Vercel Cron (daily, ~6am) ───────────────┐
        │                                                          │
   IMAP (app password)                                      Anthropic (Haiku)
        │                                                          │
   Gmail Promotions ──► /api/cron/ingest ──► score vs profile ──► Postgres
        ▲                     │                                     │
        │            re-read state of last                         │
        │            few days → signals                            ▼
   (you star / read /                                      mobile digest  ◄── you
    archive / delete)                                      (top‑N picks)      tap 👍/👎
                                                                  │
                                              weekly /api/cron/refine rewrites
                                              the taste profile from signals
```

- **Signals come from your normal Gmail behaviour.** Each morning the job re‑reads the
  last few days of mail and records whether each was starred, read, archived, left
  unread (ignored), or gone (deleted). Those become the training signal. Thumbs in the
  app are an extra, explicit signal that converges faster.
- **The taste profile is plain text you can edit** at `/settings`. The scorer reads it
  verbatim. A weekly job rewrites it from your accumulated signals; you can always edit
  it back.
- **What gets pulled.** Promotions + Updates + Forums by default (`GMAIL_SOURCES`), never
  Primary — so personal and work mail is never scored or surfaced. The pull is broad on
  purpose and the *scorer* is the filter; transactional noise just scores low. Newsletters
  that land somewhere odd can be named in `GMAIL_SOURCES`, e.g. `from:service95.com`.
- **Link diving.** Pass one scores on subject/sender/preview and flags whether an email's
  real value is behind a link. Only flagged emails at or above `DIVE_SCORE_FLOOR` — capped
  at `MAX_DIVES` per run — get their main content link fetched (unsubscribe / tracking /
  social links are filtered out, and one‑click unsubscribe is never followed) and re‑scored
  with that context. When this happens, the card shows a "read inside" marker and a direct
  "Read the piece" link.

---

## Prerequisites

- A **Postgres** database. [Neon](https://neon.tech) free tier is ideal — use the
  **pooled** connection string (the host containing `-pooler`).
- An **Anthropic API key** (<https://console.anthropic.com>).
- Your **Gmail** with **2‑Step Verification on**.
- A **Vercel** account.

---

## 1. Gmail app password

1. Turn on 2‑Step Verification: <https://myaccount.google.com/security>.
2. Create an app password: <https://myaccount.google.com/apppasswords> → name it
   "Promo Curator" → copy the 16‑character string.

> Note: app passwords require 2FA and won't be available on Advanced Protection accounts
> or where a Workspace admin has disabled them. The credential is full‑account scope —
> keep it server‑side only (it lives in env vars, never in the browser) and you can
> revoke it any time from the same page.

## 2. Database

Create a database, then run the schema once (Neon's SQL editor, or `psql`):

```bash
psql "$DATABASE_URL" -f db/schema.sql
```

> **Already ran the first version of the schema?** `create table if not exists` won't add
> new columns to an existing table, so apply this migration once instead:
>
> ```sql
> alter table emails add column if not exists list_id     text;
> alter table emails add column if not exists enriched    boolean not null default false;
> alter table emails add column if not exists context_url text;
> ```

## 3. Install & configure

```bash
npm install
cp .env.example .env.local   # then fill in the values
```

Generate the cron secret with `openssl rand -hex 32`. See `.env.example` for every
variable and what it does.

## 4. Run locally

```bash
npm run dev
```

Open <http://localhost:3000>. It'll be empty until the first ingest. Trigger one:

```bash
curl -H "Authorization: Bearer $CRON_SECRET" http://localhost:3000/api/cron/ingest
```

Refresh — your picks should appear. Set your real taste at `/settings`.

## 5. Deploy to Vercel

```bash
npx vercel
```

Then in the Vercel project: **Settings → Environment Variables**, add everything from
`.env.local` (including `CRON_SECRET` — Vercel uses it to authorise the cron calls).
Redeploy. The schedules in `vercel.json` start running automatically.

Kick off the first production run:

```bash
curl -H "Authorization: Bearer $CRON_SECRET" https://YOUR-APP.vercel.app/api/cron/ingest
```

On your phone, open the URL and **Add to Home Screen** for an app‑like icon.

---

## Seeding your taste profile

A placeholder is created on first load. Replace it at `/settings`. The more concrete,
the better — name senders, price ranges, the topics you care about, and what to bury.
Example shape:

```
Surface: new drops/sales from [brands you actually buy]; event invites near me;
anything genuinely new in [topics you follow].
Bury: generic "X% off everything" blasts; fast‑fashion lists; sign-ups I forgot about.
Borderline calls: prefer quality over discounts; skip anything that emails daily.
```

---

## Tuning

All in `.env`:

- `GMAIL_SOURCES` — Gmail areas/queries to scan (default `category:promotions,category:updates,category:forums`). Add `from:sender.com` for stragglers.
- `MAX_DIVES` / `DIVE_SCORE_FLOOR` — per-run cap on link-following, and the score below which it's skipped.
- `DIGEST_SIZE` — how many picks to show (default 10).
- `DIGEST_MIN_SCORE` — hide anything below this score (default 55).
- `LOOKBACK_DAYS` — how far back to re‑read engagement (default 3).
- `ANTHROPIC_MODEL` / `ANTHROPIC_REFINE_MODEL` — swap models if the strings change.

Scoring logic lives in `lib/scoring.ts` (the prompts and score bands), link selection in
`lib/enrich.ts` (which links count as "content"), and signal weights in `lib/db.ts`
(`getEngagementSummary`). All are meant to be edited.

> Deep dive follows links as they appear in the email, which often means hitting the
> sender's click‑tracking redirect. That's normal for opening any newsletter link, but if
> you'd rather not, narrow `lib/enrich.ts` to only follow links on the sender's own
> domain.

---

## Notes & limits

- **Runtime.** The cron and API routes run on Node (`runtime = "nodejs"`) because IMAP
  needs raw sockets — they won't work on the edge runtime.
- **Function duration.** `maxDuration` is 60s. If you get a huge volume of promos and the
  run times out, lower `LOOKBACK_DAYS`, or split the pull. Vercel **Hobby** caps
  functions at 60s.
- **Vercel Hobby cron granularity.** Hobby triggers crons roughly once per day within a
  window, and allows up to 2 jobs (this app uses 2: ingest + refine). If you need precise
  weekly timing for the refine job, run it manually with `curl` or upgrade to Pro.
- **App passwords are on Google's slow deprecation path** (officially "not recommended").
  If they're ever withdrawn, the fallback is to move the Gmail‑reading part to a Google
  Apps Script trigger (which runs first‑party under your account with no token expiry) and
  keep this app as the frontend.
- **Single user.** There's no auth on the pages — it's built for one person. Don't put it
  on a shared/public URL with real data without adding access control.

---

## Project layout

```
db/schema.sql            Postgres tables (re-run after updates to add new columns)
lib/gmail.ts             IMAP: pull promotions/updates/forums + derive signals + fetch source
lib/enrich.ts            pick the real content link from an email and fetch readable text
lib/scoring.ts           Anthropic scoring — pass 1, plus a context re-score pass
lib/profile.ts           get / set / weekly-refine the taste profile
lib/db.ts                Postgres client + digest + engagement queries
app/page.tsx             the ranked daily digest
app/DigestCard.tsx       one pick (thumbs + open in Gmail + read the piece)
app/settings/page.tsx    edit the taste profile
app/api/cron/ingest      daily: signals → pull → score → deep dive → store
app/api/cron/refine      weekly: rewrite the profile
app/api/feedback         records thumbs
app/api/profile          GET/PUT the profile
vercel.json              cron schedules
```
