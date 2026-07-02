"use client";

import { useState } from "react";
import type { EmailRow } from "@/lib/db";

function gmailLink(messageId: string | null): string | null {
  if (!messageId) return null;
  const clean = messageId.replace(/[<>]/g, "").trim();
  if (!clean) return null;
  return `https://mail.google.com/mail/u/0/#search/rfc822msgid:${encodeURIComponent(clean)}`;
}

export default function DigestCard({ email, rank }: { email: EmailRow; rank: number }) {
  const [vote, setVote] = useState<"thumbs_up" | "thumbs_down" | null>(null);
  const [pending, setPending] = useState(false);
  const link = gmailLink(email.message_id);

  async function send(signal: "thumbs_up" | "thumbs_down") {
    const next = vote === signal ? null : signal;
    setVote(next);
    setPending(true);
    try {
      // Tapping again retracts the vote server-side too — otherwise the stored
      // thumb keeps biasing scoring after the UI shows it cleared.
      await fetch("/api/feedback", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ gmailMsgid: email.gmail_msgid, signal: next ?? "clear" }),
      });
    } catch {
      /* best-effort; the next cron pass will re-read Gmail state anyway */
    } finally {
      setPending(false);
    }
  }

  return (
    <article className="flex gap-4 border-t border-line py-7 first:border-t-0">
      <div className="rank w-10 shrink-0 pt-1 text-[2.1rem] text-ink-soft">
        {String(rank).padStart(2, "0")}
      </div>

      <div className="min-w-0 flex-1">
        <div className="mb-2 flex items-center gap-3">
          <span className="eyebrow text-[0.65rem] uppercase text-ink-soft">
            {email.category ?? "Other"}
          </span>
          {email.enriched ? (
            <span className="eyebrow text-[0.6rem] uppercase text-ink-soft/70">
              · read inside
            </span>
          ) : null}
          <span className="h-px flex-1 bg-line" />
          <span className="text-[0.7rem] tabular-nums text-ink-soft">{email.score ?? "—"}</span>
        </div>

        <h2 className="text-[1.02rem] font-medium leading-snug text-ink">
          {link ? (
            <a href={link} target="_blank" rel="noreferrer" className="hover:underline">
              {email.subject ?? "(no subject)"}
            </a>
          ) : (
            (email.subject ?? "(no subject)")
          )}
        </h2>

        <p className="mt-0.5 text-[0.8rem] text-ink-soft">
          {email.sender_name || email.sender_domain || email.sender || "Unknown sender"}
        </p>

        {email.reason ? (
          <p className="rationale mt-3 text-[1.05rem] leading-snug text-ink">
            {email.reason}
          </p>
        ) : null}

        {email.context_url ? (
          <a
            href={email.context_url}
            target="_blank"
            rel="noreferrer"
            className="mt-2 inline-block text-[0.72rem] text-ink underline decoration-line underline-offset-4 hover:decoration-ink"
          >
            Read the piece ↗
          </a>
        ) : null}

        <div className="mt-4 flex items-center gap-2">
          <button
            onClick={() => send("thumbs_up")}
            disabled={pending}
            aria-pressed={vote === "thumbs_up"}
            aria-label="More like this"
            className={`rounded-full border px-3 py-1 text-[0.72rem] transition-colors ${
              vote === "thumbs_up"
                ? "border-ink bg-ink text-paper"
                : "border-line text-ink-soft hover:border-ink hover:text-ink"
            }`}
          >
            More like this
          </button>
          <button
            onClick={() => send("thumbs_down")}
            disabled={pending}
            aria-pressed={vote === "thumbs_down"}
            aria-label="Less like this"
            className={`rounded-full border px-3 py-1 text-[0.72rem] transition-colors ${
              vote === "thumbs_down"
                ? "border-negative bg-negative text-paper"
                : "border-line text-ink-soft hover:border-negative hover:text-negative"
            }`}
          >
            Less
          </button>
        </div>
      </div>
    </article>
  );
}
