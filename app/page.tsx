import Link from "next/link";
import { getLatestDigest } from "@/lib/db";
import DigestCard from "./DigestCard";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

function prettyDate(d: string | null): string {
  if (!d) return "";
  const date = new Date(d + "T00:00:00");
  return date.toLocaleDateString("en-GB", {
    weekday: "long",
    day: "numeric",
    month: "long",
  });
}

export default async function Home() {
  let date: string | null = null;
  let emails: Awaited<ReturnType<typeof getLatestDigest>>["emails"] = [];
  let dbError = false;

  try {
    const digest = await getLatestDigest();
    date = digest.date;
    emails = digest.emails;
  } catch {
    dbError = true;
  }

  return (
    <main className="mx-auto min-h-screen max-w-xl px-5 pb-20 pt-10">
      <header className="mb-8 flex items-end justify-between">
        <div>
          <p className="eyebrow text-[0.65rem] uppercase text-ink-soft">
            {date ? prettyDate(date) : "Promo curator"}
          </p>
          <h1 className="rank mt-1 text-[2.6rem] text-ink">Today&rsquo;s picks</h1>
        </div>
        <Link
          href="/settings"
          className="mb-1 text-[0.72rem] text-ink-soft underline-offset-4 hover:text-ink hover:underline"
        >
          Taste
        </Link>
      </header>

      {dbError ? (
        <EmptyState
          title="Can&rsquo;t reach the database"
          body="Check that DATABASE_URL is set and the schema has been applied, then refresh."
        />
      ) : emails.length === 0 ? (
        <EmptyState
          title="Nothing yet"
          body="No picks have been pulled. Trigger the first run from your terminal (see the README), then refresh — fresh promotions land here each morning."
        />
      ) : (
        <section>
          {emails.map((e, i) => (
            <DigestCard key={e.gmail_msgid} email={e} rank={i + 1} />
          ))}
          <p className="mt-12 text-center text-[0.7rem] text-ink-soft">
            {emails.length} {emails.length === 1 ? "pick" : "picks"} · refreshed each morning
          </p>
        </section>
      )}
    </main>
  );
}

function EmptyState({ title, body }: { title: string; body: string }) {
  return (
    <div className="border-t border-line pt-10">
      <h2 className="rank text-[1.6rem] text-ink">{title}</h2>
      <p className="mt-2 max-w-sm text-[0.85rem] leading-relaxed text-ink-soft">{body}</p>
    </div>
  );
}
