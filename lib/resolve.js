// Finds the resource a "comment to get" reel promises, using Gemini with Google Search.
// Returns a plain object; never throws for a bad answer (status "error" instead).

import { GoogleGenAI } from "@google/genai";
import { isResourceLink } from "./links.js";

export const INSTRUCTIONS = `You help someone who saves "comment to get" Instagram reels. The creator promises a link if you comment a keyword. Your job: find the promised resource yourself on the open web, so they never have to comment.

Use Google Search. Prefer the official source (GitHub repo, product site, docs). Never invent a URL: only give links you saw in search results or that are written in the caption. If a link is your best guess for an item the caption doesn't name, add "(likely)" to that item's name.

A caption that says "comment X to get it" does NOT mean the resource is private. Before calling it gated, search for where the creator also publishes it: their website, Linktree or link-in-bio page, Gumroad, Stan Store, Notion, GitHub, YouTube description, or a public waitlist/signup page. If you find it publicly, status is "found" (or "partly_found") and give that link.

Only if it is genuinely available just by DM, or cannot be identified, say so honestly ("gated" or "not_found"), and still give the creator's public page if you found one.

Answer with ONLY a JSON object, no other text:
{
  "resource_name": "short name, or a comma-separated list if several",
  "resource_links": ["url", "..."],
  "summary": "one line: what it is and why it's useful",
  "type": "github | tool | app | article | course | prompt | other",
  "status": "found | partly_found | gated | not_found",
  "keyword": "the comment keyword, if any"
}`;

export function reelPrompt(reel) {
  return `Reel type: ${reel.kind}
Creator: ${reel.creator ?? "unknown"}
Reel link: ${reel.permalink ?? "none"}
Caption:
"""
${reel.caption ?? ""}
"""`;
}


export function parseAnswer(text) {
  const m = (text ?? "").match(/\{[\s\S]*\}/);
  if (!m) return null;
  try {
    const a = JSON.parse(m[0]);
    return {
      resource_name: String(a.resource_name ?? "").trim(),
      resource_links: Array.isArray(a.resource_links) ? a.resource_links.filter(isResourceLink) : [],
      summary: String(a.summary ?? "").trim(),
      type: String(a.type ?? "other"),
      status: ["found", "partly_found", "gated", "not_found"].includes(a.status) ? a.status : "not_found",
      keyword: a.keyword ? String(a.keyword) : "",
    };
  } catch {
    return null;
  }
}

/**
 * @param {object} reel  {kind, caption, permalink, creator}
 * @param {{apiKey: string, model?: string, search?: boolean}} opts
 */
export async function resolveReel(reel, opts) {
  const ai = new GoogleGenAI({ apiKey: opts.apiKey });
  const model = opts.model || "gemini-3.5-flash-lite";
  const call = (search) =>
    ai.models.generateContent({
      model,
      contents: reelPrompt(reel),
      config: { systemInstruction: INSTRUCTIONS, ...(search ? { tools: [{ googleSearch: {} }] } : {}) },
    });

  let search = opts.search !== false;
  let res;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      res = await call(search);
      break;
    } catch (e) {
      // 429 with search on a free key: no search quota. Fall back to caption-only.
      if (e.status === 429 && search) { search = false; continue; }
      // 503 "high demand": wait and retry.
      if (e.status === 503 && attempt < 2) { await new Promise((r) => setTimeout(r, 3000)); continue; }
      return { status: "error", error: `${e.status ?? ""} ${e.message}`.trim().slice(0, 300), model, searched: search };
    }
  }
  const answer = parseAnswer(res?.text);
  if (!answer) return { status: "error", error: "model gave no JSON", model, searched: search };
  return { ...answer, model, searched: search };
}
