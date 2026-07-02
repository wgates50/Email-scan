// Picks the single most useful content link from a newsletter's HTML and fetches
// it safely. Hard rule: never return or follow unsubscribe / preference links.

const BLOCK = /unsubscribe|opt[-_]?out|email[-_]?preferences|manage[-_ ]?(your |my )?(preferences|subscription|account)|list-manage|\/preferences|\/profile|view (this )?(email )?in (your )?browser|web[-_ ]?version|webversion|forward to a friend|update (your )?profile/i;
const SOCIAL = /(facebook|instagram|twitter|x\.com|tiktok|linkedin|youtube|pinterest|threads\.net|whatsapp|t\.me|telegram|reddit|spotify\.com\/playlist)/i;
const SKIP_SCHEME = /^(mailto:|tel:|javascript:|sms:|#)/i;
const GENERIC_TEXT = /^(read more|read|shop now|shop|click here|learn more|view|view more|see more|continue reading|here|link|read on|explore)$/i;

type Anchor = { url: string; text: string };

function extractAnchors(html: string): Anchor[] {
  const out: Anchor[] = [];
  const re = /<a\b[^>]*href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi;
  let m: RegExpExecArray | null;
  while ((m = re.exec(html)) !== null) {
    const url = m[1].trim();
    const text = m[2]
      .replace(/<[^>]+>/g, " ")
      .replace(/&nbsp;/gi, " ")
      .replace(/&amp;/gi, "&")
      .replace(/\s+/g, " ")
      .trim();
    out.push({ url, text });
  }
  return out;
}

function hasRealPath(url: string): boolean {
  try {
    const u = new URL(url);
    return u.pathname.length > 1 || u.search.length > 0;
  } catch {
    return false;
  }
}

// Block-list comparison key: host + path, query/fragment ignored. The header's
// List-Unsubscribe URL and the body's visible unsubscribe anchor are rarely
// byte-identical (different tracking params), but same host+path is the same
// endpoint — exact string equality would let the body variant through.
function blockKey(url: string): string | null {
  try {
    const u = new URL(url);
    return u.hostname.toLowerCase() + u.pathname.replace(/\/+$/, "");
  } catch {
    return null;
  }
}

/**
 * Choose the primary content link. `blockUrls` should include the message's
 * List-Unsubscribe URLs so they can never be selected.
 */
export function pickPrimaryLink(html: string, blockUrls: (string | null)[] = []): string | null {
  const blocked = new Set<string>();
  for (const u of blockUrls) {
    const k = u ? blockKey(u) : null;
    if (k) blocked.add(k);
  }
  const candidates = extractAnchors(html).filter((a) => {
    if (!a.url || SKIP_SCHEME.test(a.url)) return false;
    if (!/^https?:/i.test(a.url)) return false;
    const key = blockKey(a.url);
    if (key && blocked.has(key)) return false;
    if (BLOCK.test(a.url) || BLOCK.test(a.text)) return false;
    if (SOCIAL.test(a.url)) return false;
    if (!hasRealPath(a.url)) return false; // skip bare homepages / logo links
    return true;
  });
  if (candidates.length === 0) return null;

  // Prefer the first link with descriptive (non-generic, reasonably long) text —
  // newsletters lead with their headline story.
  const descriptive = candidates.find(
    (a) => a.text.length >= 12 && !GENERIC_TEXT.test(a.text)
  );
  return (descriptive ?? candidates[0]).url;
}

function strip(html: string, max = 2200): string {
  return html
    .replace(/<head[\s\S]*?<\/head>/gi, " ")
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<nav[\s\S]*?<\/nav>/gi, " ")
    .replace(/<footer[\s\S]*?<\/footer>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&[a-z]+;/gi, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, max);
}

// These URLs come from untrusted email HTML, so the fetch must never reach
// internal/loopback services (SSRF). Newsletters have no business linking to
// IP literals or local names, so those are refused wholesale.
function isBlockedHost(hostname: string): boolean {
  const h = hostname.toLowerCase();
  if (h === "localhost" || h.endsWith(".localhost")) return true;
  if (h.endsWith(".local") || h.endsWith(".internal") || h.endsWith(".lan")) return true;
  if (h.startsWith("[")) return true; // IPv6 literal
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(h)) return true; // IPv4 literal (URL normalizes int/hex forms)
  return false;
}

const MAX_BODY_BYTES = 1_500_000; // strip() keeps 2200 chars; never buffer a multi-MB page
const MAX_REDIRECTS = 5;

async function readCapped(res: Response, maxBytes: number): Promise<string> {
  if (!res.body) return "";
  const reader = res.body.getReader();
  const decoder = new TextDecoder("utf-8", { fatal: false });
  let out = "";
  let bytes = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    bytes += value.byteLength;
    out += decoder.decode(value, { stream: true });
    if (bytes >= maxBytes) {
      await reader.cancel();
      break;
    }
  }
  return out + decoder.decode();
}

/** Fetch a URL with a tight timeout; return readable text plus the resolved URL. */
export async function fetchArticleText(
  url: string
): Promise<{ text: string; url: string } | null> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 6000);
  try {
    // Follow tracking-redirect wrappers manually so every hop's host is checked,
    // not just the first — a public wrapper could otherwise redirect internally.
    let current = url;
    let res: Response | null = null;
    for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
      const u = new URL(current);
      if (!/^https?:$/.test(u.protocol) || isBlockedHost(u.hostname)) return null;
      res = await fetch(current, {
        method: "GET",
        redirect: "manual",
        signal: controller.signal,
        cache: "no-store",
        headers: {
          "User-Agent":
            "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36",
          Accept: "text/html,application/xhtml+xml",
        },
      });
      if (res.status >= 300 && res.status < 400) {
        const loc = res.headers.get("location");
        if (!loc) return null;
        current = new URL(loc, current).toString();
        res = null;
        continue;
      }
      break;
    }
    if (!res || !res.ok) return null;
    const type = res.headers.get("content-type") ?? "";
    if (!type.includes("text/html") && !type.includes("text/plain")) return null;
    const html = await readCapped(res, MAX_BODY_BYTES);
    const text = strip(html);
    if (text.length <= 80) return null;
    return { text, url: current };
  } catch {
    return null;
  } finally {
    clearTimeout(timeout);
  }
}
