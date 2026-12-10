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
 * @param {{apiKey: string, model?: string, fallbackModel?: string, backupKey?: string,
 *          search?: boolean, timeoutMs?: number, client?: Function}} opts
 *
 * Never hangs and rarely fails: each try has a time limit; a slow or overloaded model
 * hands over to the faster fallback model; an empty prepaid balance (402) switches to
 * the backup (free) key without search.
 */
export async function resolveReel(reel, opts) {
  const makeClient = opts.client ?? ((apiKey) => new GoogleGenAI({ apiKey }));
  const primary = opts.model || "gemini-3.5-flash-lite";
  const fallback = opts.fallbackModel || primary;
  const timeoutMs = opts.timeoutMs ?? 25000;
  let key = opts.apiKey;
  let ai = makeClient(key);
  let search = opts.search !== false;
  let usedBackup = false;

  const call = async (model) => {
    const ctrl = new AbortController();
    let timer;
    const timeout = new Promise((_, reject) => {
      timer = setTimeout(() => { ctrl.abort(); reject(Object.assign(new Error(`no answer within ${timeoutMs / 1000} s`), { status: "timeout" })); }, timeoutMs);
    });
    try {
      return await Promise.race([
        ai.models.generateContent({
          model,
          contents: reelPrompt(reel),
          config: { systemInstruction: INSTRUCTIONS, abortSignal: ctrl.signal, ...(search ? { tools: [{ googleSearch: {} }] } : {}) },
        }),
        timeout,
      ]);
    } finally {
      clearTimeout(timer);
    }
  };

  // Primary model once, then the fallback model (twice, the second after a short wait).
  const plan = [primary, fallback, fallback];
  let res;
  let model = primary;
  let lastError = null;
  for (let i = 0; i < plan.length; i++) {
    model = plan[i];
    try {
      res = await call(model);
      lastError = null;
      break;
    } catch (e) {
      lastError = e;
      // 402: the prepaid balance is empty. Carry on with the free backup key (no search).
      if (e.status === 402 && opts.backupKey && !usedBackup) {
        key = opts.backupKey; ai = makeClient(key); usedBackup = true; search = false; i--; continue;
      }
      // 429 with search on a free key: no search quota. Try again without search.
      if (e.status === 429 && search) { search = false; i--; continue; }
      if (e.status === 503 || e.status === 500 || e.status === "timeout") {
        if (i === 1) await new Promise((r) => setTimeout(r, 2000));
        continue;
      }
      break; // anything else (bad key, bad request): retrying won't help
    }
  }
  const meta = { model, searched: search, ...(usedBackup ? { backupKey: true } : {}) };
  if (lastError || !res) {
    return { status: "error", error: `${lastError?.status ?? ""} ${lastError?.message ?? "no answer"}`.trim().slice(0, 300), ...meta };
  }
  const answer = parseAnswer(res.text);
  if (!answer) return { status: "error", error: "model gave no JSON", ...meta };
  return { ...answer, ...meta };
}
