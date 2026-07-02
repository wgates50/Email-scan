"use client";

import Link from "next/link";
import { useEffect, useState } from "react";

export default function SettingsPage() {
  const [profile, setProfile] = useState("");
  const [loaded, setLoaded] = useState(false);
  const [status, setStatus] = useState<"loading" | "idle" | "saving" | "saved" | "error">(
    "loading"
  );

  useEffect(() => {
    // An HTTP error must not present an empty editable profile: saving that
    // blank would overwrite the real one the user never got to see.
    fetch("/api/profile")
      .then((r) => {
        if (!r.ok) throw new Error(`HTTP ${r.status}`);
        return r.json();
      })
      .then((d) => {
        if (typeof d.profile !== "string") throw new Error("bad payload");
        setProfile(d.profile);
        setLoaded(true);
        setStatus("idle");
      })
      .catch(() => setStatus("error"));
  }, []);

  async function save() {
    setStatus("saving");
    try {
      const r = await fetch("/api/profile", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ profile }),
      });
      setStatus(r.ok ? "saved" : "error");
      if (r.ok) setTimeout(() => setStatus("idle"), 1800);
    } catch {
      setStatus("error");
    }
  }

  return (
    <main className="mx-auto min-h-screen max-w-xl px-5 pb-20 pt-10">
      <header className="mb-6 flex items-end justify-between">
        <div>
          <p className="eyebrow text-[0.65rem] uppercase text-ink-soft">What gets surfaced</p>
          <h1 className="rank mt-1 text-[2.6rem] text-ink">Taste</h1>
        </div>
        <Link
          href="/"
          className="mb-1 text-[0.72rem] text-ink-soft underline-offset-4 hover:text-ink hover:underline"
        >
          Back
        </Link>
      </header>

      <p className="mb-4 text-[0.82rem] leading-relaxed text-ink-soft">
        The scorer reads this verbatim. Be concrete about the brands and topics you want, and
        the ones you don&rsquo;t. It&rsquo;s rewritten automatically each week from what you
        star and dismiss, but you can edit it directly any time.
      </p>

      <textarea
        value={profile}
        onChange={(e) => setProfile(e.target.value)}
        disabled={!loaded}
        spellCheck={false}
        className="h-[60vh] w-full resize-none rounded-md border border-line bg-white/60 p-4 font-sans text-[0.86rem] leading-relaxed text-ink outline-none focus:border-ink"
      />

      <div className="mt-4 flex items-center gap-4">
        <button
          onClick={save}
          disabled={!loaded || status === "saving"}
          className="rounded-full bg-ink px-5 py-2 text-[0.8rem] text-paper disabled:opacity-50"
        >
          {status === "saving" ? "Saving…" : "Save"}
        </button>
        {status === "saved" && <span className="text-[0.75rem] text-ink-soft">Saved.</span>}
        {status === "error" && (
          <span className="text-[0.75rem] text-negative">Something went wrong.</span>
        )}
      </div>
    </main>
  );
}
