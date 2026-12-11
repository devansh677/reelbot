// Finds the resource a "comment to get" reel promises, using Gemini with Google Search.
// Returns a plain object; never throws for a bad answer (status "error" instead).

import { GoogleGenAI } from "@google/genai";
import { isResourceLink } from "./links.js";

export const INSTRUCTIONS = `You help someone who saves "comment to get" Instagram reels. The creator promises a link if you comment a keyword. Your job: find the promised resource yourself on the open web, so they never have to comment.

Always run Google Search before answering, even if you think you already know the answer: names change and memory goes stale. Search the exact names in the caption, and the creator's handle plus the keyword. Prefer the official source (GitHub repo, product site, docs). Never invent a URL: only give links you saw in search results or that are written in the caption. If a link is your best guess for an item the caption doesn't name, add "(likely)" to that item's name.

A caption that says "comment X to get it" does NOT mean the resource is private. Before calling it gated, search for where the creator also publishes it: their website, Linktree or link-in-bio page, Gumroad, Stan Store, Notion, GitHub, YouTube description, or a public waitlist/signup page. If you find it publicly, status is "found" (or "partly_found") and give that link.

The tool is often named only in the video, not the caption. So before giving up, search the creator's handle with the caption's topic on the platforms where creators repost the same video with the name written out: YouTube Shorts, TikTok, X, LinkedIn, Threads and their own blog or newsletter. A reel that shows a tool's name on screen is usually about a public tool that search can find.

If the reel lists several tools, repos or skills, give one link per item (its official repo or site), up to 10, in the order shown, and name the list in resource_name.

Only if it is genuinely available just by DM, or cannot be identified, say so honestly ("gated" or "not_found"), and still give the creator's public page if you found one.

When you found the resource, also judge honestly whether it is worth the reader's time, from what search shows, not from the creator's hype: is it real and maintained (stars, recent updates, users, reviews), free or paid, and genuinely better than well-known alternatives? "yes" = solid and useful, "maybe" = useful only for some or still early, "no" = hype, abandoned, a thin wrapper, or a sales funnel. Keep every text field short: people read this on a phone in two seconds.

Answer with ONLY a JSON object, no other text:
{
  "resource_name": "short name, or a comma-separated list if several",
  "resource_links": ["url", "..."],
  "summary": "what it is, at most 12 words",
  "type": "github | tool | app | article | course | prompt | other",
  "status": "found | partly_found | gated | not_found",
  "keyword": "the comment keyword, if any",
  "named": true or false: true only if the caption (or creator) names this exact resource, or search showed this creator presenting it; false if you picked something that merely fits the topic,
  "worth_it": "yes | maybe | no (only when found)",
  "verdict": "the honest reason, at most 8 words"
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
      named: a.named !== false && a.named !== "false",
      worth_it: ["yes", "maybe", "no"].includes(String(a.worth_it ?? "").toLowerCase()) ? String(a.worth_it).toLowerCase() : "",
      verdict: String(a.verdict ?? "").trim().slice(0, 200),
    };
  } catch {
    return null;
  }
}

/**
 * @param {object} reel  {kind, caption, permalink, creator}
 * @param {{apiKey: string, model?: string, fallbackModel?: string, escalateModel?: string,
 *          backupKey?: string, search?: boolean, timeoutMs?: number, escalateTimeoutMs?: number, retryWaitMs?: number, client?: Function,
 *          linkOk?: (url: string) => Promise<boolean>}} opts
 *
 * Cheap first, careful only when needed: the cheap model answers every reel; only when it
 * doesn't find the resource is the stronger (pricier, thinking) model asked. Each try has a
 * time limit; a slow or overloaded model hands over to the fallback model; an empty prepaid
 * balance (402) switches to the backup (free) key without search. Links that don't exist
 * are dropped before anything is shown.
 */
// When each paid key's balance ran out (402). For an hour after, reels go straight to the
// backup key instead of first asking the empty one again.
const emptyAt = new Map();
const EMPTY_FOR_MS = 60 * 60 * 1000;

export async function resolveReel(reel, opts) {
  const usage = { in: 0, out: 0, think: 0, calls: 0 };
  const skipPaid = opts.backupKey && Date.now() - (emptyAt.get(opts.apiKey) ?? 0) < EMPTY_FOR_MS;
  const state = skipPaid
    ? { key: opts.backupKey, usedBackup: true, search: false }
    : { key: opts.apiKey, usedBackup: false, search: opts.search !== false };
  const makeClient = opts.client ?? ((apiKey) => new GoogleGenAI({ apiKey }));
  state.ai = makeClient(state.key);
  // Both answers often share links: check each link once.
  const seen = new Map();
  const linkOk = opts.linkOk && ((u) => {
    if (!seen.has(u)) seen.set(u, opts.linkOk(u).catch(() => true));
    return seen.get(u);
  });

  const main = opts.model || "gemini-3.5-flash-lite";
  const first = await tryModels(reel, [main, opts.fallbackModel || main], opts, state, makeClient, usage, null);
  let result = await checkLinks(first, linkOk);

  // A second opinion, not a must: one try with a shorter limit, so the reply is never held up long. Skipped
  // without search (on the backup key, or after a 429): with nothing to look up, the
  // stronger model could only guess links.
  if (opts.escalateModel && result.status !== "found" && result.status !== "error" && state.search) {
    const quick = { ...opts, timeoutMs: opts.escalateTimeoutMs ?? 15000 };
    const second = await checkLinks(await tryModels(reel, [opts.escalateModel], quick, state, makeClient, usage, "low", { retry: false }), linkOk);
    if (rank(second) > rank(result)) result = { ...second, escalated: true };
  }
  return { ...result, usage, ...(state.usedBackup ? { backupKey: true } : {}) };
}

const STATUS_RANK = { found: 4, partly_found: 3, gated: 2, not_found: 1, error: 0 };
const rank = (r) => (STATUS_RANK[r.status] ?? 0) * 100 + Math.min((r.resource_links ?? []).length, 99);

/** Drop links that don't exist (a 404), and lower the status if none are left. */
async function checkLinks(result, linkOk) {
  const links = result.resource_links ?? [];
  if (!linkOk || !links.length) return result;
  const ok = await Promise.all(links.map(linkOk));
  const kept = links.filter((_, i) => ok[i]);
  if (kept.length === links.length) return result;
  let status = result.status;
  if (!kept.length && (status === "found" || status === "partly_found")) status = "not_found";
  return { ...result, resource_links: kept, status, droppedLinks: links.length - kept.length };
}

/** One answer from the first model in `models` that gives one; the rest are fallbacks. */
async function tryModels(reel, models, opts, state, makeClient, usage, thinkingLevel, { retry = true } = {}) {
  const timeoutMs = opts.timeoutMs ?? 20000;
  const call = async (model) => {
    const ctrl = new AbortController();
    let timer;
    const timeout = new Promise((_, reject) => {
      timer = setTimeout(() => { ctrl.abort(); reject(Object.assign(new Error(`no answer within ${timeoutMs / 1000} s`), { status: "timeout" })); }, timeoutMs);
    });
    try {
      return await Promise.race([
        state.ai.models.generateContent({
          model,
          contents: reelPrompt(reel),
          config: {
            systemInstruction: INSTRUCTIONS,
            abortSignal: ctrl.signal,
            ...(state.search ? { tools: [{ googleSearch: {} }] } : {}),
            ...(thinkingLevel ? { thinkingConfig: { thinkingLevel } } : {}),
          },
        }),
        timeout,
      ]);
    } finally {
      clearTimeout(timer);
    }
  };

  // Two tries at most (main model, then the fallback, or the same one again).
  const plan = retry ? [models[0], models[1] ?? models[0]] : [models[0]];
  let res;
  let model = plan[0];
  let lastError = null;
  for (let i = 0; i < plan.length; i++) {
    model = plan[i];
    try {
      usage.calls++;
      res = await call(model);
      lastError = null;
      break;
    } catch (e) {
      lastError = e;
      // 402: the prepaid balance is empty. Carry on with the free backup key (no search).
      if (e.status === 402 && opts.backupKey && !state.usedBackup) {
        emptyAt.set(opts.apiKey, Date.now());
        state.key = opts.backupKey; state.ai = makeClient(state.key); state.usedBackup = true; state.search = false; i--; continue;
      }
      // 429 on the last try with search on: likely no search quota (a free key). One more
      // try without search. Earlier, it's treated as a passing rate limit (search kept).
      if (e.status === 429 && state.search && i === plan.length - 1) { state.search = false; i--; continue; }
      if (e.status === 429 || e.status === 503 || e.status === 500 || e.status === "timeout") {
        if (i < plan.length - 1) await new Promise((r) => setTimeout(r, opts.retryWaitMs ?? 1500));
        continue;
      }
      break; // anything else (bad key, bad request): retrying won't help
    }
  }
  const u = res?.usageMetadata ?? {};
  usage.in += u.promptTokenCount ?? 0;
  usage.out += u.candidatesTokenCount ?? 0;
  usage.think += u.thoughtsTokenCount ?? 0;
  const meta = { model, searched: state.search };
  if (lastError || !res) {
    return { status: "error", error: `${lastError?.status ?? ""} ${lastError?.message ?? "no answer"}`.trim().slice(0, 300), ...meta };
  }
  const answer = parseAnswer(res.text);
  if (!answer) return { status: "error", error: "model gave no JSON", ...meta };
  return { ...answer, ...meta };
}
