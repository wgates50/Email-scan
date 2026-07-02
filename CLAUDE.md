# CLAUDE.md — Promo Curator

Operating manual for working on this repo. Read `README.md` for full human setup;
this file is the agent-facing version: architecture, conventions, and the non-obvious
constraints that must not be "fixed" away.

> This file is deliberately complete. The highest-signal parts are **Invariants** and
> **Gotchas** — if trimming for context budget, keep those and the command list, and let
> the file map / data model be re-derived from code.

---

## What this is

A single-user web app that pulls the user's Gmail promotional + newsletter mail, scores
each message against an editable taste profile, and serves a ranked **top-N daily digest**
on mobile. It learns from real Gmail behaviour (star / read / archive / delete) plus
explicit thumbs. Stack: **Next.js 15 (App Router) + TypeScript + Tailwind v3**, **Postgres**
(via `postgres` / postgres.js), **Gmail over IMAP** (via `imapflow`), **Anthropic SDK** for
scoring. Deploys to **Vercel** with two cron jobs.

## Commands

- `npm run dev` — local dev server.
- `npm run build` — **this is the validation gate.** Runs the production build + TypeScript
  typecheck + lint. There is **no test suite**, so a green `npm run build` is how you confirm
  a change is sound. Always run it before considering work done.
- `npm run start` — run the production build locally.
- Apply schema: `psql "$DATABASE_URL" -f db/schema.sql` (fresh DB only — see Migrations).
- Trigger ingest manually: `curl -H "Authorization: Bearer $CRON_SECRET" <base>/api/cron/ingest`
- Trigger profile refine: `curl -H "Authorization: Bearer $CRON_SECRET" <base>/api/cron/refine`

## Architecture & data flow

Daily cron → `/api/cron/ingest` does, in order:
1. **Derive signals** — re-read current Gmail state of the last `LOOKBACK_DAYS` of mail and
   classify each as starred / read / archived / ignored / deleted. Replaces prior *auto*
   signals (explicit thumbs are preserved).
2. **Pull** today's mail across every configured Gmail source (`lib/gmail.ts`), de-duplicated.
3. **Score (pass 1)** — batch one Anthropic call (`lib/scoring.ts`) over sender+subject+preview
   against the profile + an engagement summary. Returns score, category, reason, and a `dive`
   flag.
4. **Link dive (pass 2, selective)** — for `dive` emails at/above `DIVE_SCORE_FLOOR`, capped at
   `MAX_DIVES`: fetch the HTML body, pick the primary content link (`lib/links.ts`), fetch it,
   re-score with the real content. Runs in parallel.
5. **Store** the batch with final scores in Postgres.

Weekly cron → `/api/cron/refine` rewrites the taste profile from accumulated signals.

Read path: `app/page.tsx` (server component) reads the latest digest from Postgres and renders
ranked `DigestCard`s. Thumbs POST to `/api/feedback`. Profile is edited at `/settings` via
`/api/profile`.

## File map

```
db/schema.sql              Postgres tables (emails, signals, taste_profile)
lib/db.ts                  postgres.js client + getLatestDigest + getEngagementSummary
lib/gmail.ts               IMAP: pullRecentMail, deriveSignals, fetchHtmlBodies
lib/links.ts               pickPrimaryLink + fetchArticleText (safe link diving)
lib/scoring.ts             scoreEmails (pass 1, batched) + enrichWithContent (pass 2)
lib/profile.ts             getProfile / setProfile / refineProfile (+ seeds default)
app/api/cron/ingest/route  the daily orchestrator (all 5 steps above)
app/api/cron/refine/route  weekly profile rewrite
app/api/feedback/route     records thumbs_up / thumbs_down / clear (retract)
app/api/profile/route      GET / PUT the profile
app/page.tsx               ranked daily digest
app/DigestCard.tsx         one pick: thumbs, open-in-Gmail, "read inside" marker
app/settings/page.tsx      taste-profile editor
vercel.json                cron schedules
```

## Data model

- **emails** — one row per pulled message. Keys: `gmail_msgid` (X-GM-MSGID, unique, used to
  re-read state), `message_id` (RFC822, builds the Gmail deep link), `list_id`, `score`,
  `category`, `reason`, `enriched` (bool, set when a link dive happened), `context_url`
  (resolved article URL), `digest_date`.
- **signals** — `signal_type` ∈ {starred, read, archived, ignored, deleted, thumbs_up,
  thumbs_down}; `source` ∈ {auto, explicit}. Engagement weighting lives in
  `getEngagementSummary` in `lib/db.ts`.
- **taste_profile** — single row (`id=1`), plain-text profile the scorer reads verbatim.

## Invariants — do NOT change these without explicit instruction

1. **Auth is IMAP + app password by design. Do NOT switch to Gmail OAuth.** On a personal
   @gmail account, an OAuth app in "testing" mode gets refresh tokens that expire after 7
   days (breaks the daily cron weekly), and going to production with Gmail's restricted scopes
   requires a paid third-party security audit. The app-password/IMAP path deliberately sidesteps
   all of that. This is the single most important constraint.
2. **All IMAP and route code runs on the Node runtime** (`export const runtime = "nodejs"`).
   IMAP needs raw TCP sockets — the edge runtime cannot do this. Never add edge runtime to any
   route that touches `lib/gmail.ts` or `lib/db.ts`.
3. **Never follow unsubscribe links.** `pickPrimaryLink` excludes unsubscribe / preferences /
   manage / social / tracking-chrome links, and the message's `List-Unsubscribe` URL is passed
   in as an explicit block. One-click unsubscribe (RFC 8058) would silently opt the user out.
   Do not loosen these filters.
4. **Pull broad, score narrow.** The Gmail pull is intentionally inclusive across areas
   (`GMAIL_SOURCES`); the *scorer* + `DIGEST_MIN_SCORE` is the filter. Do not "fix" noise by
   narrowing the IMAP query — fix it in the profile, the scoring prompt, or the threshold.
5. **Single-user app. No auth on the pages.** Don't introduce multi-tenant assumptions. Don't
   expose it on a public URL with real data without first adding access control (see Backlog).
6. **Validate with `npm run build`.** No tests exist; the typecheck is the safety net.

## Gotchas (these are correct as written — don't "correct" them)

- **imapflow:** IMAP search uses `gmailraw` (lowercase) for the X-GM-RAW extension; envelope
  address is `from.address`; Gmail message id is `msg.emailId`; Gmail labels are `msg.labels`.
- **postgres.js:** `prepare: false` is required for the pooled (Neon pooler) connection — keep
  it. Use a **pooled** `DATABASE_URL`. Build intervals with `make_interval(days => ${n}::int)`,
  not string concatenation. Array params go through `= any(${arr})`. Bulk insert via
  `sql\`insert into t ${sql(rows)}\``.
- **Cron auth:** routes require `Authorization: Bearer $CRON_SECRET`; Vercel sends this header
  automatically to cron paths when `CRON_SECRET` is set. Don't remove the check.
- **Model strings are env-overridable** (`ANTHROPIC_MODEL`, `ANTHROPIC_REFINE_MODEL`) because
  they change over time. Don't hardcode model names in `lib/scoring.ts` / `lib/profile.ts`.
- **HTML body selection** in `fetchHtmlBodies` is a heuristic (MIME part 1 vs 2, prefer the one
  with `<a`). It handles common newsletters; unusual MIME trees may need `bodyStructure` walking.

## Environment

See `.env.example` for the full annotated list. Required: `DATABASE_URL`, `ANTHROPIC_API_KEY`,
`GMAIL_USER`, `GMAIL_APP_PASSWORD`, `CRON_SECRET`. Tuning: `GMAIL_SOURCES`, `DIGEST_SIZE`,
`DIGEST_MIN_SCORE`, `LOOKBACK_DAYS`, `MAX_DIVES`, `DIVE_SCORE_FLOOR`, `ANTHROPIC_MODEL`,
`ANTHROPIC_REFINE_MODEL`. Gmail requires 2-Step Verification on; the app password is generated
at https://myaccount.google.com/apppasswords.

## Migrations

`db/schema.sql` uses `create table if not exists`, so re-running it will **not** add columns to
an existing table. If the DB predates the `list_id` / `enriched` / `context_url` columns, run:

```sql
alter table emails add column if not exists list_id     text;
alter table emails add column if not exists enriched    boolean not null default false;
alter table emails add column if not exists context_url text;
-- Signal upserts key on this; de-duplicate signals rows first if it errors.
create unique index if not exists signals_msgid_source_idx on signals (gmail_msgid, source);
drop index if exists signals_msgid_idx;
```

## Tuning surface (where to make common changes)

- **What counts as relevant** → the profile (`/settings`) and the scoring prompt / score bands in
  `lib/scoring.ts` (`SYSTEM`).
- **How behaviour maps to taste** → signal weights in `getEngagementSummary` (`lib/db.ts`).
- **Which mail gets pulled** → `GMAIL_SOURCES` (e.g. add `from:service95.com`).
- **Link-dive aggressiveness** → `MAX_DIVES`, `DIVE_SCORE_FLOOR`, and the picker heuristics /
  block patterns in `lib/links.ts`.
- **Digest size / cutoff** → `DIGEST_SIZE`, `DIGEST_MIN_SCORE`.

## Known limitations

- The "primary content link" picker (`lib/links.ts`) takes the first descriptive link; some
  newsletters may need per-source tuning.
- Article extraction is a crude HTML→text strip (no reader-mode library) — see Backlog.
- Signal derivation approximates "deleted" as "no longer matches the promotions search," which
  conflates true deletion with being moved out of the category. Fine as a taste signal.
- `category:promotions`-style IMAP search occasionally needs the `newer_than` window widened on
  the very first run against a fresh account.
- Vercel Hobby caps function duration and cron frequency (verify current limits before relying on
  them). Keep dive work bounded; the pipeline already parallelises and uses per-fetch timeouts.

## Backlog (likely next tasks)

- **"Run now" button** on the digest page to trigger a refresh from the phone (needs a safe way to
  invoke the cron without exposing `CRON_SECRET` client-side — e.g. a server action).
- **Better article extraction** — `@mozilla/readability` + a DOM lib for cleaner dive content.
- **Digest email push** so it genuinely "pushes" (compose + send the top-N each morning), not just
  a page to open.
- **PWA icons** + offline shell for a nicer home-screen install.
- **Per-sender controls** — mute / always-include a sender from the UI (writes to profile or a
  rules table).
- **Access control** before any non-local deployment (a shared token or basic auth middleware).
- **Thread de-duplication** so a re-sent / threaded newsletter isn't scored twice.
