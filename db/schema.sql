-- Run this once against your Postgres database (Neon SQL editor, or psql).

-- Single-row table holding the editable natural-language taste profile.
create table if not exists taste_profile (
  id           int primary key default 1,
  profile_text text not null,
  updated_at   timestamptz not null default now(),
  constraint single_row check (id = 1)
);

-- One row per promotional email we've pulled and scored.
create table if not exists emails (
  id            bigserial primary key,
  gmail_msgid   text not null unique,   -- Gmail's X-GM-MSGID, used to re-read state later
  message_id    text,                   -- RFC822 Message-ID, used to build a Gmail deep link
  thread_id     text,                   -- Gmail X-GM-THRID
  received_at   timestamptz,
  sender        text,                   -- full from address
  sender_name   text,
  sender_domain text,                   -- e.g. "lemaire.com"
  subject       text,
  snippet       text,
  list_id       text,                   -- mailing list id, if the message is a newsletter
  category      text,                   -- assigned by the scorer
  score         int,                    -- 0-100 relevance, assigned by the scorer
  reason        text,                   -- one-line rationale, assigned by the scorer
  enriched      boolean not null default false, -- true if we read the email's linked content
  context_url   text,                   -- resolved URL of the content we read, if any
  digest_date   date not null,          -- which day's digest this belongs to
  created_at    timestamptz not null default now()
);
create index if not exists emails_digest_idx on emails (digest_date, score desc);
create index if not exists emails_domain_idx on emails (sender_domain);

-- Engagement signals. Some are derived automatically from Gmail state
-- (starred / read / archived / ignored / deleted); thumbs are explicit taps.
create table if not exists signals (
  id            bigserial primary key,
  gmail_msgid   text not null,
  sender_domain text,
  signal_type   text not null,   -- starred | read | archived | ignored | deleted | thumbs_up | thumbs_down
  source        text not null default 'auto',  -- 'auto' (derived) or 'explicit' (thumbs)
  created_at    timestamptz not null default now()
);
create index if not exists signals_domain_idx on signals (sender_domain);
-- One live signal per message per source ('auto' is refreshed by the daily
-- ingest, 'explicit' by thumbs); the upserts key on this index.
create unique index if not exists signals_msgid_source_idx on signals (gmail_msgid, source);

-- Safe to re-run: adds the deep-dive column if you created emails before it existed.
alter table emails add column if not exists context_url text;
