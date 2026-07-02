import { ImapFlow } from "imapflow";

export type PulledEmail = {
  uid: number; // transient, used within a run to re-fetch bodies
  gmailMsgid: string;
  messageId: string | null;
  threadId: string | null;
  receivedAt: Date | null;
  sender: string | null;
  senderName: string | null;
  senderDomain: string | null;
  subject: string | null;
  snippet: string | null;
  listId: string | null;
  listUnsubscribe: string[]; // https unsubscribe URLs — NEVER auto-follow these
};

export type DerivedSignal = {
  gmailMsgid: string;
  senderDomain: string | null;
  signalType: "starred" | "read" | "archived" | "ignored" | "deleted";
};

const ALL_MAIL = "[Gmail]/All Mail";

// Which Gmail "areas" to pull from. Configurable so you can add a specific
// sender/list that Gmail files somewhere unexpected, e.g. "from:service95.com".
function sources(): string[] {
  return (process.env.GMAIL_SOURCES ?? "category:promotions,category:updates,category:forums")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
}

function client(): ImapFlow {
  return new ImapFlow({
    host: "imap.gmail.com",
    port: 993,
    secure: true,
    auth: { user: process.env.GMAIL_USER!, pass: process.env.GMAIL_APP_PASSWORD! },
    logger: false,
  });
}

function domainOf(address: string | undefined | null): string | null {
  if (!address) return null;
  const at = address.lastIndexOf("@");
  if (at === -1) return null;
  return address.slice(at + 1).toLowerCase().trim() || null;
}

// Pull a single header value out of the raw header buffer, handling folded lines.
// Unfold first (RFC 5322: continuation lines start with whitespace) — matching
// against the folded form truncates multi-line values like List-Unsubscribe.
function header(buf: Buffer | undefined, name: string): string | null {
  if (!buf) return null;
  const text = buf.toString("utf8").replace(/\r?\n[ \t]+/g, " ");
  const m = text.match(new RegExp(`^${name}:[ \\t]*(.*)`, "im"));
  return m ? m[1].replace(/\s+/g, " ").trim() : null;
}

// All https URLs in a List-Unsubscribe header. RFC 2369/8058 allow several
// comma-separated <url> entries; every one of them must reach the block list.
function unsubscribeUrls(value: string | null): string[] {
  if (!value) return [];
  const out: string[] = [];
  const re = /<(https?:[^>]+)>/gi;
  let m: RegExpExecArray | null;
  while ((m = re.exec(value)) !== null) out.push(m[1]);
  return out;
}

function toSnippet(buf: Buffer | undefined, max = 280): string | null {
  if (!buf) return null;
  const text = buf
    .toString("utf8")
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/\s+/g, " ")
    .trim();
  return text ? text.slice(0, max) : null;
}

/**
 * Pull recent mail from every configured source, unioned and de-duplicated.
 * Captures List-Id / List-Unsubscribe so the scorer knows what's a newsletter
 * and so we can later avoid ever following an unsubscribe link.
 */
export async function pullRecentMail(days = 1): Promise<PulledEmail[]> {
  const c = client();
  await c.connect();
  const out: PulledEmail[] = [];
  try {
    const lock = await c.getMailboxLock(ALL_MAIL);
    try {
      const seen = new Set<number>();
      const uids: number[] = [];
      for (const q of sources()) {
        const found = await c.search({ gmailraw: `${q} newer_than:${days}d` }, { uid: true });
        if (found) for (const u of found) if (!seen.has(u)) { seen.add(u); uids.push(u); }
      }
      if (uids.length === 0) return out;

      for await (const msg of c.fetch(
        uids,
        {
          uid: true,
          envelope: true,
          internalDate: true,
          threadId: true,
          bodyParts: ["1"],
          headers: ["list-id", "list-unsubscribe", "precedence"],
        },
        { uid: true }
      )) {
        const from = msg.envelope?.from?.[0];
        const fromAddr = from?.address ?? null;
        const received =
          msg.internalDate instanceof Date
            ? msg.internalDate
            : msg.internalDate
              ? new Date(msg.internalDate)
              : null;
        const listIdRaw = header(msg.headers, "list-id");
        const listUnsub = header(msg.headers, "list-unsubscribe");
        out.push({
          uid: msg.uid,
          gmailMsgid: msg.emailId ?? String(msg.uid),
          messageId: msg.envelope?.messageId ?? null,
          threadId: msg.threadId ?? null,
          receivedAt: received,
          sender: fromAddr,
          senderName: from?.name ?? null,
          senderDomain: domainOf(fromAddr),
          subject: msg.envelope?.subject ?? null,
          snippet: toSnippet(msg.bodyParts?.get("1")),
          listId: listIdRaw?.match(/<([^>]+)>/)?.[1] ?? listIdRaw,
          listUnsubscribe: unsubscribeUrls(listUnsub),
        });
      }
    } finally {
      lock.release();
    }
  } finally {
    await c.logout();
  }
  return out;
}

/**
 * Fetch HTML bodies for a small set of messages (the "dive" candidates).
 * Heuristic: of MIME parts 1 and 2, take whichever actually looks like HTML.
 */
export async function fetchHtmlBodies(uids: number[]): Promise<Map<number, string>> {
  const map = new Map<number, string>();
  if (uids.length === 0) return map;
  const c = client();
  await c.connect();
  try {
    const lock = await c.getMailboxLock(ALL_MAIL);
    try {
      for await (const msg of c.fetch(uids, { uid: true, bodyParts: ["1", "2"] }, { uid: true })) {
        const p1 = msg.bodyParts?.get("1")?.toString("utf8") ?? "";
        const p2 = msg.bodyParts?.get("2")?.toString("utf8") ?? "";
        const pick = /<a\b/i.test(p2) ? p2 : /<a\b/i.test(p1) ? p1 : p2.length > p1.length ? p2 : p1;
        if (pick) map.set(msg.uid, pick);
      }
    } finally {
      lock.release();
    }
  } finally {
    await c.logout();
  }
  return map;
}

/**
 * Re-read current Gmail state of previously-seen messages to derive engagement
 * signals across all configured sources.
 */
export async function deriveSignals(
  knownMsgids: { gmailMsgid: string; senderDomain: string | null }[],
  days = 3
): Promise<DerivedSignal[]> {
  if (knownMsgids.length === 0) return [];
  const c = client();
  await c.connect();
  const signals: DerivedSignal[] = [];
  try {
    const lock = await c.getMailboxLock(ALL_MAIL);
    try {
      const seen = new Set<number>();
      const uids: number[] = [];
      for (const q of sources()) {
        const found = await c.search({ gmailraw: `${q} newer_than:${days}d` }, { uid: true });
        if (found) for (const u of found) if (!seen.has(u)) { seen.add(u); uids.push(u); }
      }

      const present = new Map<string, { seen: boolean; flagged: boolean; inInbox: boolean }>();
      if (uids.length) {
        for await (const msg of c.fetch(uids, { uid: true, flags: true, labels: true }, { uid: true })) {
          const id = msg.emailId ?? String(msg.uid);
          const flags = msg.flags ?? new Set<string>();
          const labels = msg.labels ?? new Set<string>();
          present.set(id, {
            seen: flags.has("\\Seen"),
            flagged: flags.has("\\Flagged"),
            inInbox: labels.has("\\Inbox"),
          });
        }
      }

      for (const known of knownMsgids) {
        const state = present.get(known.gmailMsgid);
        let signalType: DerivedSignal["signalType"];
        if (!state) signalType = "deleted";
        else if (state.flagged) signalType = "starred";
        else if (!state.inInbox) signalType = "archived";
        else if (state.seen) signalType = "read";
        else signalType = "ignored";
        signals.push({ gmailMsgid: known.gmailMsgid, senderDomain: known.senderDomain, signalType });
      }
    } finally {
      lock.release();
    }
  } finally {
    await c.logout();
  }
  return signals;
}
