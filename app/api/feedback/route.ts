import { NextRequest, NextResponse } from "next/server";
import { sql } from "@/lib/db";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function POST(req: NextRequest) {
  let body: { gmailMsgid?: string; signal?: string };
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: "invalid json" }, { status: 400 });
  }

  const { gmailMsgid, signal } = body;
  if (!gmailMsgid || (signal !== "thumbs_up" && signal !== "thumbs_down")) {
    return NextResponse.json({ error: "bad request" }, { status: 400 });
  }

  try {
    const rows = await sql<{ sender_domain: string | null }[]>`
      select sender_domain from emails where gmail_msgid = ${gmailMsgid} limit 1
    `;
    const domain = rows[0]?.sender_domain ?? null;

    // One explicit verdict per email: replace any previous thumb.
    await sql`
      delete from signals
      where source = 'explicit' and gmail_msgid = ${gmailMsgid}
    `;
    await sql`
      insert into signals (gmail_msgid, sender_domain, signal_type, source)
      values (${gmailMsgid}, ${domain}, ${signal}, 'explicit')
    `;
    return NextResponse.json({ ok: true });
  } catch (err) {
    console.error("Feedback failed:", err);
    return NextResponse.json({ ok: false, error: String(err) }, { status: 500 });
  }
}
