import { NextRequest, NextResponse } from "next/server";
import { sql, getEngagementSummary } from "@/lib/db";
import { getProfile } from "@/lib/profile";
import { pullRecentMail, deriveSignals, fetchHtmlBodies, type PulledEmail } from "@/lib/gmail";
import { scoreEmails, enrichWithContent, type Score } from "@/lib/scoring";
import { pickPrimaryLink, fetchArticleText } from "@/lib/links";

// IMAP needs raw sockets -> Node runtime, not edge.
export const runtime = "nodejs";
export const maxDuration = 60;
export const dynamic = "force-dynamic";

function authorized(req: NextRequest): boolean {
  const secret = process.env.CRON_SECRET;
  return !!secret && req.headers.get("authorization") === `Bearer ${secret}`;
}

export async function GET(req: NextRequest) {
  if (!authorized(req)) return NextResponse.json({ error: "unauthorized" }, { status: 401 });

  const lookback = Number(process.env.LOOKBACK_DAYS ?? 3);
  const maxDives = Number(process.env.MAX_DIVES ?? 5);
  const diveFloor = Number(process.env.DIVE_SCORE_FLOOR ?? 45);
  const summary: Record<string, unknown> = {};

  try {
    // 1) Refresh engagement signals from current Gmail state.
    const recent = await sql<{ gmail_msgid: string; sender_domain: string | null }[]>`
      select gmail_msgid, sender_domain from emails
      where received_at >= now() - make_interval(days => ${lookback}::int)
    `;
    const derived = await deriveSignals(
      recent.map((r) => ({ gmailMsgid: r.gmail_msgid, senderDomain: r.sender_domain })),
      lookback
    );
    if (derived.length) {
      // Atomic per-row replace of the auto signal; explicit thumbs (source =
      // 'explicit') live in their own rows and are untouched.
      await sql`insert into signals ${sql(
        derived.map((d) => ({
          gmail_msgid: d.gmailMsgid,
          sender_domain: d.senderDomain,
          signal_type: d.signalType,
          source: "auto",
        }))
      )} on conflict (gmail_msgid, source) do update
        set signal_type = excluded.signal_type,
            sender_domain = excluded.sender_domain,
            created_at = now()`;
    }
    summary.signalsDerived = derived.length;

    // 2) Pull today's mail from every configured source.
    const pulled = await pullRecentMail(1);
    summary.pulled = pulled.length;

    const existing = await sql<{ gmail_msgid: string }[]>`
      select gmail_msgid from emails
      where gmail_msgid = any(${pulled.length ? pulled.map((p) => p.gmailMsgid) : [""]})
    `;
    const seen = new Set(existing.map((e) => e.gmail_msgid));
    const fresh = pulled.filter((p) => !seen.has(p.gmailMsgid));
    summary.new = fresh.length;

    if (fresh.length === 0) return NextResponse.json({ ok: true, ...summary });

    // 3) First pass: score the batch on sender + subject + snippet.
    const [profile, engagement] = await Promise.all([getProfile(), getEngagementSummary()]);
    const scores = await scoreEmails(fresh, profile, engagement);
    const enriched = new Array<boolean>(fresh.length).fill(false);
    const contextUrls = new Array<string | null>(fresh.length).fill(null);

    // 4) Decide which emails are worth a link dive, capped.
    const diveIdx = scores
      .map((s, i) => ({ i, s }))
      .filter(({ s }) => s.dive && s.score >= diveFloor)
      .sort((a, b) => b.s.score - a.s.score)
      .slice(0, maxDives)
      .map(({ i }) => i);
    summary.diveCandidates = diveIdx.length;

    if (diveIdx.length) {
      const bodies = await fetchHtmlBodies(diveIdx.map((i) => fresh[i].uid));

      const dives = await Promise.all(
        diveIdx.map(async (i) => {
          const email: PulledEmail = fresh[i];
          const empty = { i, result: null as Omit<Score, "dive"> | null, url: null as string | null };
          try {
            const html = bodies.get(email.uid);
            if (!html) return empty;
            const link = pickPrimaryLink(html, email.listUnsubscribe);
            if (!link) return empty;
            const fetched = await fetchArticleText(link);
            if (!fetched) return empty;
            const result = await enrichWithContent(email, fetched.text, profile);
            return { i, result, url: fetched.url };
          } catch (err) {
            // A dive is optional enrichment: one failure must never reject the
            // Promise.all and abort the whole ingest before the store step.
            console.error(`Dive failed for ${email.gmailMsgid}:`, err);
            return empty;
          }
        })
      );

      let count = 0;
      for (const { i, result, url } of dives) {
        if (!result) continue;
        scores[i] = { ...scores[i], ...result };
        enriched[i] = true;
        contextUrls[i] = url;
        count++;
      }
      summary.dived = count;
    }

    // 5) Store the batch with final scores.
    const today = new Date().toISOString().slice(0, 10);
    await sql`insert into emails ${sql(
      fresh.map((e, i) => ({
        gmail_msgid: e.gmailMsgid,
        message_id: e.messageId,
        thread_id: e.threadId,
        received_at: e.receivedAt,
        sender: e.sender,
        sender_name: e.senderName,
        sender_domain: e.senderDomain,
        subject: e.subject,
        snippet: e.snippet,
        list_id: e.listId,
        category: scores[i].category,
        score: scores[i].score,
        reason: scores[i].reason,
        enriched: enriched[i],
        context_url: contextUrls[i],
        digest_date: today,
      }))
    )} on conflict (gmail_msgid) do nothing`;

    return NextResponse.json({ ok: true, ...summary });
  } catch (err) {
    console.error("Ingest failed:", err);
    return NextResponse.json({ ok: false, error: String(err), ...summary }, { status: 500 });
  }
}
