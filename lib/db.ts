import postgres from "postgres";

// Reuse one client across hot reloads / serverless invocations.
// `max: 1` keeps connection count low on serverless; pair with a POOLED
// connection string (Neon's "-pooler" host) for safety under concurrency.
const globalForDb = globalThis as unknown as { sql?: postgres.Sql };

export const sql =
  globalForDb.sql ??
  postgres(process.env.DATABASE_URL!, {
    max: 1,
    idle_timeout: 20,
    connect_timeout: 15,
    prepare: false, // required for transaction-pooled connections (e.g. Neon pooler)
  });

if (process.env.NODE_ENV !== "production") globalForDb.sql = sql;

export type EmailRow = {
  id: number;
  gmail_msgid: string;
  message_id: string | null;
  thread_id: string | null;
  received_at: string | null;
  sender: string | null;
  sender_name: string | null;
  sender_domain: string | null;
  subject: string | null;
  snippet: string | null;
  list_id: string | null;
  category: string | null;
  score: number | null;
  reason: string | null;
  enriched: boolean;
  context_url: string | null;
  digest_date: string;
};

// Pulls the most recent digest's picks, highest score first.
export async function getLatestDigest(): Promise<{
  date: string | null;
  emails: EmailRow[];
}> {
  const minScore = Number(process.env.DIGEST_MIN_SCORE ?? 55);
  const size = Number(process.env.DIGEST_SIZE ?? 10);

  const latest = await sql<{ d: string }[]>`
    select max(digest_date)::text as d from emails
  `;
  const date = latest[0]?.d ?? null;
  if (!date) return { date: null, emails: [] };

  const emails = await sql<EmailRow[]>`
    select * from emails
    where digest_date = ${date} and score >= ${minScore}
    order by score desc nulls last, received_at desc
    limit ${size}
  `;
  return { date, emails };
}

// Builds a compact summary of which senders the user engages with vs ignores,
// fed to the scorer as behavioural context. Weights are deliberately simple.
export async function getEngagementSummary(): Promise<string> {
  const rows = await sql<{ sender_domain: string; weight: number }[]>`
    select
      sender_domain,
      sum(case signal_type
        when 'starred'     then  3
        when 'thumbs_up'   then  3
        when 'read'        then  1
        when 'archived'    then  1
        when 'ignored'     then -1
        when 'deleted'     then -3
        when 'thumbs_down' then -3
        else 0 end) as weight
    from signals
    where sender_domain is not null
    group by sender_domain
    -- Auto signals need 2+ occurrences to filter one-off noise, but a single
    -- explicit thumb is a deliberate act and should steer scoring immediately.
    having count(*) >= 2 or bool_or(source = 'explicit')
  `;

  if (rows.length === 0) return "No engagement history yet.";

  const liked = rows
    .filter((r) => Number(r.weight) > 1)
    .sort((a, b) => Number(b.weight) - Number(a.weight))
    .slice(0, 12)
    .map((r) => r.sender_domain);
  const disliked = rows
    .filter((r) => Number(r.weight) < -1)
    .sort((a, b) => Number(a.weight) - Number(b.weight))
    .slice(0, 12)
    .map((r) => r.sender_domain);

  const parts: string[] = [];
  if (liked.length) parts.push(`Engages with: ${liked.join(", ")}.`);
  if (disliked.length) parts.push(`Ignores or deletes: ${disliked.join(", ")}.`);
  return parts.length ? parts.join(" ") : "No strong sender signals yet.";
}
