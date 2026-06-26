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

/**
 * Choose the primary content link. `blockUrls` should include the message's
 * List-Unsubscribe URL so it can never be selected.
 */
export function pickPrimaryLink(html: string, blockUrls: (string | null)[] = []): string | null {
  const blocked = new Set(blockUrls.filter(Boolean).map((u) => u as string));
  const candidates = extractAnchors(html).filter((a) => {
    if (!a.url || SKIP_SCHEME.test(a.url)) return false;
    if (!/^https?:/i.test(a.url)) return false;
    if (blocked.has(a.url)) return false;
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

/** Fetch a URL with a tight timeout; return readable text plus the resolved URL. */
export async function fetchArticleText(
  url: string
): Promise<{ text: string; url: string } | null> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 6000);
  try {
    const res = await fetch(url, {
      method: "GET",
      redirect: "follow", // resolves tracking-redirect wrappers
      signal: controller.signal,
      cache: "no-store",
      headers: {
        "User-Agent":
          "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36",
        Accept: "text/html,application/xhtml+xml",
      },
    });
    if (!res.ok) return null;
    const type = res.headers.get("content-type") ?? "";
    if (!type.includes("text/html") && !type.includes("text/plain")) return null;
    const html = await res.text();
    const text = strip(html);
    if (text.length <= 80) return null;
    return { text, url: res.url || url };
  } catch {
    return null;
  } finally {
    clearTimeout(timeout);
  }
}
