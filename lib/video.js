// Reads what a reel's video shows and says, for reels whose caption doesn't name the
// resource. Used only after the caption-based lookup came back without it.
//  1. Apify's official Instagram reel scraper gives the video file and the creator
//     (about $0.0036 a reel). The bot's own server can't: Instagram refuses it.
//  2. Gemini watches the video at low resolution and lists what is named on screen or
//     spoken (a 60-second reel is roughly 6,000 tokens on the cheap model, about ₹0.15).

import { GoogleGenAI } from "@google/genai";

const APIFY_RUN =
  "https://api.apify.com/v2/acts/apify~instagram-reel-scraper/run-sync-get-dataset-items?timeout=60";
// Gemini takes inline files up to 20 MB per request; base64 adds a third.
const MAX_VIDEO_BYTES = 14 * 1024 * 1024;

export const WATCH_PROMPT = `This Instagram reel promises a resource to people who comment a keyword. Watch it.

First, list every tool, app, website, GitHub repo, product, course, template or file that is named on screen or spoken, written exactly as shown or said, plus any URL or @handle shown. One per line, at most 20 lines. If nothing is named, write NONE.

Then a line with only ---

Then, in at most 120 words, what the reel shows or teaches, step by step. Copy any prompt or template text shown on screen word for word.`;

/** {videoUrl, creator, caption, seconds} for a public reel, or null. */
export async function reelFromApify(permalink, { token, fetchImpl = fetch, timeoutMs = 70000 } = {}) {
  if (!token || !permalink) return null;
  const res = await fetchImpl(APIFY_RUN, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
    body: JSON.stringify({ username: [permalink], resultsLimit: 1 }),
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) throw new Error(`Apify answered ${res.status}`);
  const item = (await res.json())?.[0];
  if (!item || item.error) throw new Error(`Apify: ${item?.errorDescription || item?.error || "no reel returned"}`);
  return {
    videoUrl: item.videoUrl ?? null,
    creator: item.ownerUsername ?? null,
    caption: item.caption ?? null,
    seconds: item.videoDuration ?? null,
    comments: usefulComments(item),
  };
}

/**
 * {names, notes, usage} from Gemini watching the video: names is "" when nothing is
 * named; notes is what the reel shows or teaches (any prompt shown, copied word for word).
 */
export async function watchVideo(videoUrl, { apiKey, model = "gemini-3.5-flash-lite", fetchImpl = fetch, client, timeoutMs = 45000 } = {}) {
  const res = await fetchImpl(videoUrl, { signal: AbortSignal.timeout(20000) });
  if (!res.ok) throw new Error(`video download ${res.status}`);
  const bytes = Buffer.from(await res.arrayBuffer());
  if (bytes.length > MAX_VIDEO_BYTES) throw new Error(`video too big (${Math.round(bytes.length / 1048576)} MB)`);

  const ai = client ?? new GoogleGenAI({ apiKey });
  const answer = await ai.models.generateContent({
    model,
    contents: [{
      role: "user",
      parts: [
        { inlineData: { mimeType: "video/mp4", data: bytes.toString("base64") } },
        { text: WATCH_PROMPT },
      ],
    }],
    config: { mediaResolution: "MEDIA_RESOLUTION_LOW", abortSignal: AbortSignal.timeout(timeoutMs) },
  });
  const u = answer.usageMetadata ?? {};
  const [listPart, ...rest] = String(answer.text ?? "").trim().split(/^\s*---\s*$/m);
  const notes = rest.join("\n").trim().slice(0, 1500);
  const text = listPart.trim();
  const names = /^none\.?$/i.test(text) ? "" : text.split("\n")
    .map((l) => l.trim().replace(/^([-*•]|\d+[.)])\s*/, ""))
    .filter((l) => l && !/:$/.test(l) && !/^(sure|here (are|is))\b/i.test(l))
    .filter((l) => !/^none\.?$/i.test(l))
    .slice(0, 20).join("\n");
  return { names, notes, usage: { in: u.promptTokenCount ?? 0, out: u.candidatesTokenCount ?? 0 } };
}

/**
 * The comments worth reading: the creator's own first (they often pin the link there),
 * then others that carry a link. At most 8 short lines, "" when none.
 */
export function usefulComments(item) {
  const owner = String(item.ownerUsername ?? "").toLowerCase();
  const all = [...(item.latestComments ?? [])];
  if (item.firstComment && !all.some((c) => c.text === item.firstComment)) all.unshift({ text: item.firstComment });
  const byCreator = all.filter((c) => owner && String(c.ownerUsername ?? "").toLowerCase() === owner);
  const withLink = all.filter((c) => !byCreator.includes(c) && /https?:\/\/|www\.|\.(com|io|ai|dev|app|so|co)\b/i.test(c.text ?? ""));
  return [...byCreator.map((c) => `@${c.ownerUsername} (creator): ${c.text}`), ...withLink.map((c) => `${c.ownerUsername ? `@${c.ownerUsername}` : "someone"}: ${c.text}`)]
    .map((l) => String(l).replace(/\s+/g, " ").slice(0, 200))
    .slice(0, 8)
    .join("\n");
}

export const RECREATE_PROMPT = `The creator of this Instagram reel gives a prompt or template only by DM. From what the reel shows, write a version the reader can use right now. Output only the prompt or template itself, ready to paste, at most 120 words, with [placeholders] for anything personal. No introduction, no notes.`;

/** Our own version of a DM-only prompt or template, made from the reel; "" if unsure. */
export async function recreateResource({ name, caption, notes }, { apiKey, model = "gemini-3.5-flash-lite", client, timeoutMs = 20000 } = {}) {
  if (!notes) return "";
  const ai = client ?? new GoogleGenAI({ apiKey });
  const answer = await ai.models.generateContent({
    model,
    contents: `${RECREATE_PROMPT}\n\nResource: ${name || "unknown"}\nCaption: ${String(caption ?? "").slice(0, 600)}\nWhat the reel shows:\n${notes}`,
    config: { abortSignal: AbortSignal.timeout(timeoutMs) },
  });
  return String(answer.text ?? "").trim().slice(0, 900);
}
