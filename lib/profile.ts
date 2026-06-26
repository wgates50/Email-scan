import Anthropic from "@anthropic-ai/sdk";
import { sql } from "./db";

const DEFAULT_PROFILE = `# Taste profile — EDIT THIS in /settings

Describe, in plain language, what makes a promotional email worth your attention.
Be specific about brands, topics, and the *kind* of thing you want surfaced — and
just as specific about what to bury. The scorer reads this verbatim, so concrete
beats vague.

## Surface these
- (e.g. new arrivals or sales from a short list of brands you actually buy)
- (e.g. event invites for things near you)

## Bury these
- (e.g. generic "X% off everything" blasts from sign-ups you forgot about)
- (e.g. anything from fast-fashion mailing lists)

## Notes
- Tone, price range, anything else that tips a borderline call.`;

export async function getProfile(): Promise<string> {
  // Seed a default row the first time, so the app never renders an empty profile.
  await sql`
    insert into taste_profile (id, profile_text)
    values (1, ${DEFAULT_PROFILE})
    on conflict (id) do nothing
  `;
  const rows = await sql<{ profile_text: string }[]>`
    select profile_text from taste_profile where id = 1
  `;
  return rows[0]?.profile_text ?? DEFAULT_PROFILE;
}

export async function setProfile(text: string): Promise<void> {
  await sql`
    insert into taste_profile (id, profile_text, updated_at)
    values (1, ${text}, now())
    on conflict (id) do update
      set profile_text = excluded.profile_text, updated_at = now()
  `;
}

// Weekly job: look at recent signals and rewrite the profile to reflect them.
// Conservative by design — it refines wording and adds learned senders, it does
// not throw away what the user wrote.
export async function refineProfile(): Promise<{ changed: boolean }> {
  const current = await getProfile();

  // Gather concrete examples the model can reason about.
  const liked = await sql<{ subject: string; sender_domain: string }[]>`
    select e.subject, e.sender_domain
    from signals s join emails e on e.gmail_msgid = s.gmail_msgid
    where s.signal_type in ('starred', 'thumbs_up')
    order by s.created_at desc
    limit 25
  `;
  const disliked = await sql<{ subject: string; sender_domain: string }[]>`
    select e.subject, e.sender_domain
    from signals s join emails e on e.gmail_msgid = s.gmail_msgid
    where s.signal_type in ('deleted', 'thumbs_down')
    order by s.created_at desc
    limit 25
  `;

  if (liked.length === 0 && disliked.length === 0) return { changed: false };

  const anthropic = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY });
  const fmt = (rows: { subject: string; sender_domain: string }[]) =>
    rows.map((r) => `- [${r.sender_domain ?? "?"}] ${r.subject ?? ""}`).join("\n") || "(none)";

  const msg = await anthropic.messages.create({
    model: process.env.ANTHROPIC_REFINE_MODEL ?? "claude-sonnet-4-6",
    max_tokens: 1500,
    system:
      "You maintain a user's natural-language taste profile for filtering promotional email. " +
      "Given the current profile and recent positive/negative examples, return an improved profile. " +
      "Preserve the user's own intent and structure; refine wording and fold in concrete senders/topics " +
      "the evidence supports. Do not invent preferences not supported by the examples. " +
      "Return ONLY the revised profile text, no preamble.",
    messages: [
      {
        role: "user",
        content:
          `CURRENT PROFILE:\n${current}\n\n` +
          `RECENTLY LIKED (starred / thumbed up):\n${fmt(liked)}\n\n` +
          `RECENTLY DISMISSED (deleted / thumbed down):\n${fmt(disliked)}\n\n` +
          `Return the revised profile.`,
      },
    ],
  });

  const text = msg.content
    .filter((b): b is Anthropic.TextBlock => b.type === "text")
    .map((b) => b.text)
    .join("")
    .trim();

  if (text && text.length > 40) {
    await setProfile(text);
    return { changed: true };
  }
  return { changed: false };
}
