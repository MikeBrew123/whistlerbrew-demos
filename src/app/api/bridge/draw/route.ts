import { NextRequest, NextResponse } from "next/server";
import { cfEnv, kv, secret, tally } from "../shared";

export const runtime = "edge";

// Private test of the pet caricature (page: /draw, public/shadow/draw.html).
// Needs header x-draw-key = DRAW_KEY; without it this endpoint doesn't exist.
// mode "draw" → Claude reads the photo (markings, expression, captions), then an image model draws the caricature.
//               body.fix is the owner's "that's not quite them" note for a redraw.
// mode "rate" → "is it them?" / "did you laugh?" / "which would you want?" answers, kept as draw:fb:<time>:<id> in BRIDGE KV for a year.
// Photos and drawings are never stored here.

const MODEL = "claude-opus-5-6"; // much funnier captions than Sonnet in a side by side on ten pets (2026-12-26)
const ARTIST = "google/nano-banana";
const DAILY_DRAWINGS = 25; // whole site, about 8 cents each (4 to read and write, 4 to draw)
const MAX_IMAGE_B64 = 2_500_000;

const LOOK = `You brief a caricature artist and write the caption for the print. Look at the photo of someone's pet.

Return ONLY valid JSON:
{"pet":true,"kind":"dog","markings":"...","expression":"...","feature":"...","drafts":["..."],"captions":["","","","","","","",""]}

- pet: false if no real animal is clearly the main subject. Then leave the other fields empty.
- kind: dog, cat, rabbit, etc. If there are several animals, brief the most prominent one.
- markings: what the owner would recognise this individual by, and which side of the picture each is on: coat colour and length, colour patches and where they sit, eye colours, ears (say plainly whether each is pointed, floppy, or small and folded flat against the head), muzzle, body shape and pose. Mention a collar, or say "no collar". Two sentences. Only what you can see. Never name a brand; call it a plain blue can.
- expression: the attitude in this face, pushed to a ridiculous extreme, as an instruction to the artist, ending in a comparison to a person in a petty human situation. Example: "Flat, heavy half-closed eyelids and a straight unsmiling mouth, like a bouncer who has heard your excuse before. NOT smiling." If it isn't smiling, say so. If it is asleep, make it comically passed out.
- feature: the one or two most distinctive things about its looks or body, the ones a street caricature artist would blow up. If the photo shows the whole body from a distance, the face must still become the star.
- drafts: sixteen quick caption candidates, each from a different premise.
- captions: the eight funniest of them. The first four are shown first, so put the best four there, the one that lands fastest at the top.

The captions are what this pet is thinking, in its own voice. They print on a mug.
The bar: the owner snorts, then reads it aloud to whoever is in the room. A smile is a failure.
How to get there:
- The pet is completely sincere and completely unhinged. It has beliefs, grudges, a legal position, a career. It never knows it is funny.
- Start from the look on THIS face and what THIS pet is doing. Decide what outrageous thing just happened, and say the line at the worst possible moment. The reader fills in the rest.
- Root it in real pet life every owner knows. The message with the photo names a few places to start; use them only where they suit this face, each at most once, and prefer anything funny you can see in the photo.
- Turn on the last word or the second sentence. The end must be worse, or dumber, than the reader expected.
- Confess too much, threaten politely, or be deeply wrong about something with total confidence.
- Twelve words at most, two short sentences at most. Cut every word that isn't working.
The level to hit, never reuse or lightly reword these: "I let the burglar in. He had references." / "I replied to your boss. We don't work there anymore." / "I'll wipe my feet. Which pillow is yours?"
Banned because they are bland: "I saw what you did", "You know what you did", "I'm not mad", "You're late", "I was told", "This is my X now", "Verdict:", and anything that would suit any animal with any face.
Overused, so avoid: blaming a cat or dog the family doesn't own, "I raised you from a kitten", "Bathe me again and", dinner being minutes late, helping you look for something it ate.
It must be true in ANY home. You know only what is in the photo, so never assume or deny another pet, children, a partner, a parent, a garden, a particular meal, a hobby or how long they have had this animal. Safe ground is what every owner has: a bed, a sofa, a door, a bathroom, a phone, shoes, a fridge, visitors, the vet, work.
No invented names for people. Say "you", "your boss", "the mailman", "the vet".
Keep it warm underneath. Never: divorce, custody, affairs, money trouble, funerals, or anything that could sting a real family. No jokes about the animal's weight, age, illness, injury or death. No puns, "hooman", known memes or catchphrases, brands, emojis, em-dashes, swearing or sex. Do not describe the picture.
No toilet jokes, no gore. It must land on first read, on a mug, with no photo beside it.
Every one of the eight is a different joke with a different premise: a different subject, a different place and a different shape of sentence. If the owner rejects one, none of the others may fail for the same reason. No subject word (bath, bed, boss, vet, door, mailman) appears in more than one. Mix confessions, threats, delusions, complaints, announcements and requests.`;

// A different handful per pet, so two friends comparing don't get the same joke.
const TOPICS = ["the vet", "bath night", "the vacuum", "the mailman", "the sofa", "the closed bathroom door", "3 a.m.", "the laundry", "a house guest", "the car", "a video call", "your boss", "a missing sock", "the bin", "the fridge", "the doorbell", "your side of the bed", "a cardboard box", "the groomer", "something outside the window", "the treat jar", "a cushion", "nail trimming", "the television", "the food bowl", "the kitchen counter", "your phone", "your password", "online shopping", "a delivery", "your shoes", "the neighbours", "the rent", "the mirror", "Mondays", "the thermostat", "your alarm clock", "house rules"];
const someTopics = () => TOPICS.map((t) => [Math.random(), t] as const).sort((a, b) => a[0] - b[0]).slice(0, 8).map((x) => x[1]).join(", ");

type Look = { pet: boolean; kind: string; markings: string; expression: string; feature: string; captions: string[] };

const artistPrompt = (l: Look, fix: string) => `Draw a professional caricature of this exact ${l.kind}, the way a great street caricature artist would. Likeness comes first: the owner must recognise this individual instantly. These features MUST be right: ${l.markings}
Now push its expression to a ridiculous extreme: ${l.expression}
Exaggerate this most: ${l.feature}
The head must be at least half the height of the whole drawing, on a tiny body, with big comic distortion, even if the photo shows the full body. Ears are ears, never a hat. Bold black ink outlines, flat bright colours, isolated on a pure plain white background with margin, filling most of the frame. One animal only. Do not add a collar, clothing or props that are not in the photo. If the pet is holding or wearing something, keep it but leave it blank: no logos, labels or brand names. No people, no background scene, no floor, no frame or border, no shadow, no text.${fix ? `\nThe owner looked at an earlier drawing and said this was wrong, so correct it: "${fix}"` : ""}`;

const fail = (error: string, message: string, status: number) => NextResponse.json({ error, message }, { status });
const LOST_PENCIL = "The artist lost their pencil. Try again in a minute.";

async function look(media_type: string, data: string): Promise<Look | null> {
  const resp = await fetch("https://api.anthropic.com/v1/messages", {
    method: "POST",
    headers: { "Content-Type": "application/json", "x-api-key": secret("ANTHROPIC_API_KEY") ?? "", "anthropic-version": "2023-06-01" },
    body: JSON.stringify({
      model: MODEL,
      max_tokens: 6000,
      output_config: { effort: "medium" },
      system: LOOK,
      messages: [{ role: "user", content: [{ type: "image", source: { type: "base64", media_type, data } }, { type: "text", text: `Here is the pet. Places to start: ${someTopics()}.` }] }],
    }),
  });
  if (!resp.ok) {
    console.error("draw: anthropic", resp.status, (await resp.text()).slice(0, 300));
    return null;
  }
  const reply = await resp.json();
  await tally(kv(), { claude_calls: 1, claude_in: reply?.usage?.input_tokens, claude_out: reply?.usage?.output_tokens });
  const raw: string = (reply?.content ?? []).filter((c: { type: string }) => c.type === "text").map((c: { text: string }) => c.text).join("");
  try {
    const l = JSON.parse(raw.match(/\{[\s\S]*\}/)?.[0] ?? "") as Look;
    l.captions = (Array.isArray(l.captions) ? l.captions : []).map((c) => String(c).replace(/\s*\u2014\s*/g, ", ").trim()).filter(Boolean).slice(0, 8);
    return l;
  } catch {
    console.error("draw: unreadable reply", raw.slice(0, 200));
    return null;
  }
}

async function draw(l: Look, photo: string, fix: string): Promise<string | null> {
  const headers = { Authorization: `Bearer ${secret("REPLICATE_API_TOKEN") ?? ""}`, "Content-Type": "application/json" };
  let resp = await fetch(`https://api.replicate.com/v1/models/${ARTIST}/predictions`, {
    method: "POST",
    headers: { ...headers, Prefer: "wait=55" },
    body: JSON.stringify({ input: { prompt: artistPrompt(l, fix), image_input: [photo], aspect_ratio: "1:1", output_format: "jpg" } }),
  });
  if (!resp.ok) {
    console.error("draw: replicate", resp.status, (await resp.text()).slice(0, 300));
    return null;
  }
  let p = await resp.json();
  for (let i = 0; i < 15 && (p.status === "starting" || p.status === "processing"); i++) {
    await new Promise((r) => setTimeout(r, 2000));
    resp = await fetch(p.urls.get, { headers });
    if (!resp.ok) return null;
    p = await resp.json();
  }
  if (p.status !== "succeeded") {
    console.error("draw: artist", p.status, String(p.error ?? "").slice(0, 300));
    return null;
  }
  const img = await fetch(Array.isArray(p.output) ? p.output[0] : p.output);
  if (!img.ok) return null;
  const bytes = new Uint8Array(await img.arrayBuffer());
  let bin = "";
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return `data:${img.headers.get("content-type")?.split(";")[0] ?? "image/jpeg"};base64,${btoa(bin)}`;
}

export async function POST(req: NextRequest) {
  const want = secret("DRAW_KEY");
  if (!want || req.headers.get("x-draw-key") !== want) return new Response(null, { status: 404 });
  const body = await req.json().catch(() => ({}));
  const store = kv();
  // Online, the daily cap depends on the store: without it, refuse rather than draw uncapped.
  if (!store && Object.keys(cfEnv()).length) return fail("down", LOST_PENCIL, 503);

  if (body.mode === "rate") {
    const yes = (v: unknown) => (typeof v === "boolean" ? v : null);
    const oneOf = (v: unknown, ok: string[]) => (ok.includes(String(v)) ? v : null);
    const row = { them: yes(body.them), laugh: oneOf(body.laugh, ["loud", "smile", "no"]), want: oneOf(body.want, ["mug", "sticker", "shirt", "picture", "none"]), caption: String(body.caption ?? "").slice(0, 80), note: String(body.note ?? "").slice(0, 300) };
    await store?.put(`draw:fb:${new Date().toISOString()}:${crypto.randomUUID().slice(0, 6)}`, JSON.stringify(row), { expirationTtl: 60 * 60 * 24 * 365 });
    return NextResponse.json({ ok: true });
  }

  const m = typeof body.image === "string" ? body.image.match(/^data:(image\/(?:jpeg|png|webp));base64,([A-Za-z0-9+/=]+)$/) : null;
  if (!m || m[2].length > MAX_IMAGE_B64) return fail("photo", "That photo didn't come through. Try another one.", 400);

  const key = `draw:count:${new Date().toISOString().slice(0, 10)}`;
  const used = parseInt((await store?.get(key)) ?? "0", 10) || 0;
  if (used >= DAILY_DRAWINGS) return fail("rest", "The artist has drawn all day and gone to bed. Back tomorrow.", 429);

  const l = await look(m[1], m[2]);
  if (!l) return fail("down", LOST_PENCIL, 502);
  if (!l.pet) return fail("nopet", "We couldn't find a pet in there. Try a photo where their face is easy to see.", 422);

  await store?.put(key, String(used + 1), { expirationTtl: 60 * 60 * 26 });
  const drawing = await draw(l, body.image, String(body.fix ?? "").replace(/["\n]/g, " ").slice(0, 200).trim());
  if (!drawing) return fail("down", LOST_PENCIL, 502);
  await tally(store, { drawings: 1 });
  return NextResponse.json({ drawing, captions: l.captions });
}
