import Anthropic from "@anthropic-ai/sdk";
import type { PulledEmail } from "./gmail";

export type Score = {
  score: number; // 0-100
  category: string;
  reason: string; // short rationale
  dive: boolean; // would reading the linked content help judge/summarise this?
};

const CATEGORIES = [
  "Fashion",
  "Tech",
  "Food & Drink",
  "Events",
  "Travel",
  "Home",
  "Finance",
  "Health & Fitness",
  "Media",
  "Newsletter",
  "Other",
];

const SYSTEM = `You curate a person's promotional and newsletter email. For each email, decide how much it deserves their attention, given their taste profile and how they've engaged with senders before.

Return a relevance score 0-100:
- 80-100: clearly worth surfacing — matches stated interests or a sender they engage with.
- 50-79: plausibly interesting; borderline.
- 0-49: noise — generic blasts, fast-fashion spam, receipts, sign-ups they've ignored.

Assign exactly one category from: ${CATEGORIES.join(", ")}.
Write a reason of at most 12 words, concrete and specific (name the brand/offer/topic). No filler.

Also set "dive": true ONLY when reading the email's main linked content would materially improve the judgement or let you summarise it — i.e. a curated newsletter whose body is just teasers/headlines and the real substance is behind links. Set "dive": false for self-contained promos, sales, receipts, or anything where the subject already tells you everything.

Respond with ONLY a JSON array, one object per email, in input order:
[{"i": 0, "score": 87, "category": "Newsletter", "reason": "...", "dive": true}]
No prose, no code fences.`;

function extractJson(text: string): unknown {
  const fenced = text.replace(/```json/gi, "").replace(/```/g, "").trim();
  const start = fenced.indexOf("[");
  const end = fenced.lastIndexOf("]");
  if (start === -1 || end === -1) throw new Error("No JSON array in model output");
  return JSON.parse(fenced.slice(start, end + 1));
}

function client(): Anthropic {
  return new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY });
}

// Emails per API call. Each scored object costs ~40-60 output tokens, so a
// heavy promo day (100+ emails) in one call would overrun max_tokens, truncate
// the JSON array, and neutral-default the entire batch.
const SCORE_BATCH = 40;

export async function scoreEmails(
  emails: PulledEmail[],
  profile: string,
  engagement: string
): Promise<Score[]> {
  if (emails.length === 0) return [];
  if (emails.length > SCORE_BATCH) {
    const chunks: PulledEmail[][] = [];
    for (let i = 0; i < emails.length; i += SCORE_BATCH) {
      chunks.push(emails.slice(i, i + SCORE_BATCH));
    }
    const results = await Promise.all(
      chunks.map((chunk) => scoreEmails(chunk, profile, engagement))
    );
    return results.flat();
  }

  const list = emails
    .map((e, i) => {
      const parts = [
        `#${i}`,
        `From: ${e.senderName ?? ""} <${e.sender ?? "?"}>`,
        e.listId ? `Newsletter: ${e.listId}` : null,
        `Subject: ${e.subject ?? "(no subject)"}`,
      ].filter(Boolean);
      if (e.snippet) parts.push(`Preview: ${e.snippet.slice(0, 200)}`);
      return parts.join("\n");
    })
    .join("\n\n");

  const msg = await client().messages.create({
    model: process.env.ANTHROPIC_MODEL ?? "claude-haiku-4-5-20251001",
    max_tokens: 4096,
    system: SYSTEM,
    messages: [
      {
        role: "user",
        content:
          `TASTE PROFILE:\n${profile}\n\n` +
          `BEHAVIOUR:\n${engagement}\n\n` +
          `EMAILS (${emails.length}):\n${list}\n\n` +
          `Score every email. Return the JSON array.`,
      },
    ],
  });

  const text = msg.content
    .filter((b): b is Anthropic.TextBlock => b.type === "text")
    .map((b) => b.text)
    .join("");

  const scores: Score[] = emails.map(() => ({
    score: 50,
    category: "Other",
    reason: "",
    dive: false,
  }));

  try {
    const parsed = extractJson(text) as Array<{
      i?: number;
      score?: number;
      category?: string;
      reason?: string;
      dive?: boolean;
    }>;
    for (const item of parsed) {
      const i = typeof item.i === "number" ? item.i : -1;
      if (i < 0 || i >= scores.length) continue;
      scores[i] = {
        score: Math.max(0, Math.min(100, Math.round(Number(item.score ?? 50)))),
        category: CATEGORIES.includes(item.category ?? "") ? item.category! : "Other",
        reason: (item.reason ?? "").toString().slice(0, 120),
        dive: item.dive === true,
      };
    }
  } catch (err) {
    console.error("Scoring parse failed, using neutral defaults:", err);
  }

  return scores;
}

/**
 * Second pass for a single "dive" email: re-judge it using the actual content
 * pulled from its primary link, and write a richer reason. Returns null when
 * the response can't be parsed — callers keep the first-pass score, since a
 * neutral fallback here would silently downgrade a good pick.
 */
export async function enrichWithContent(
  email: PulledEmail,
  articleText: string,
  profile: string
): Promise<Omit<Score, "dive"> | null> {
  const msg = await client().messages.create({
    model: process.env.ANTHROPIC_MODEL ?? "claude-haiku-4-5-20251001",
    max_tokens: 400,
    system:
      "You re-score one newsletter email now that you can see what its main link actually contains. " +
      "Given the user's taste profile and the linked content, return how much this specific issue deserves their attention. " +
      "The reason (max 16 words) should name what's actually in it and why it does or doesn't fit. " +
      `Respond with ONLY JSON: {"score": 0-100, "category": "one of: ${CATEGORIES.join(", ")}", "reason": "..."}`,
    messages: [
      {
        role: "user",
        content:
          `TASTE PROFILE:\n${profile}\n\n` +
          `EMAIL:\nFrom: ${email.senderName ?? ""}\nSubject: ${email.subject ?? ""}\n\n` +
          `WHAT THE MAIN LINK CONTAINS:\n${articleText.slice(0, 2000)}\n\n` +
          `Return the JSON.`,
      },
    ],
  });

  const text = msg.content
    .filter((b): b is Anthropic.TextBlock => b.type === "text")
    .map((b) => b.text)
    .join("");

  try {
    // Tolerate fences and stray prose around the object, like extractJson does.
    const cleaned = text.replace(/```json/gi, "").replace(/```/g, "").trim();
    const start = cleaned.indexOf("{");
    const end = cleaned.lastIndexOf("}");
    if (start === -1 || end === -1) return null;
    const obj = JSON.parse(cleaned.slice(start, end + 1)) as {
      score?: number;
      category?: string;
      reason?: string;
    };
    if (typeof obj.score !== "number") return null;
    return {
      score: Math.max(0, Math.min(100, Math.round(obj.score))),
      category: CATEGORIES.includes(obj.category ?? "") ? obj.category! : "Newsletter",
      reason: (obj.reason ?? "").toString().slice(0, 160),
    };
  } catch {
    return null;
  }
}
