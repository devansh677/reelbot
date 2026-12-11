// Builds the real outside connections for handleMessage() from environment variables.

import { resolveReel } from "./resolve.js";
import { sendText, fetchCreator, usernameOf, latestTemplateFrom } from "./instagram.js";
import { unwrapLink, linkExists, repoFacts } from "./links.js";
import * as sheet from "./sheet.js";
import { classify } from "./events.js";
import { reelFromApify, watchVideo, recreateResource } from "./video.js";
import { creatorPage } from "./bio.js";

// Message ids seen lately. Kept in memory, so it catches Meta's repeat deliveries that
// reach the same warm instance (most do: they come seconds apart).
const seenMids = new Map();
const SEEN_FOR_MS = 10 * 60 * 1000;
function firstSeen(mid) {
  const now = Date.now();
  for (const [m, t] of seenMids) if (now - t > SEEN_FOR_MS) seenMids.delete(m); else break;
  if (seenMids.has(mid)) return false;
  seenMids.set(mid, now);
  return true;
}

export function realDeps(env = process.env, rawLog = console.log) {
  // ALLOWED_SENDERS: the owner's Instagram-scoped id(s). Only they get reel lookups.
  const owners = (env.ALLOWED_SENDERS ?? "").split(",").map((s) => s.trim()).filter(Boolean);
  const s = env.SHEET_URL ? { url: env.SHEET_URL, secret: env.SHEET_SECRET } : null;

  // Every log line still goes to Vercel's log; failures and alerts are also written to the
  // Sheet's "Events" tab, which keeps them after Vercel's one-hour log window.
  const pending = [];
  const event = (ev) => {
    if (!s || !ev) return;
    pending.push(sheet.logEvent(ev, s).catch((e) => rawLog(`(event not saved: ${e.message})`)));
  };
  const log = (line) => { rawLog(line); event(classify(line)); };
  const token = env.IG_ACCESS_TOKEN;
  const noSheet = (what, fallback) => () => { log(`(no SHEET_URL) skipped ${what}`); return Promise.resolve(fallback); };

  return {
    log,
    event,
    /** Wait for event writes to finish (call before the function ends). */
    flush: () => Promise.allSettled(pending.splice(0)),
    ownerId: owners[0],
    firstSeen,
    // SELF_IGSID: the resource account's id in its own chat with itself. Reels you send
    // from the account to itself are treated like reels from the owner.
    selfId: env.SELF_IGSID || "",
    isOwner: (id) => owners.includes(id) || (Boolean(env.SELF_IGSID) && id === env.SELF_IGSID),
    resourceHandle: env.RESOURCE_HANDLE || "",
    send: (to, text) => {
      if (!token) { log(`(no IG_ACCESS_TOKEN) would message ${to}:\n${text}`); return Promise.resolve(); }
      return sendText(to, text, { token, igUserId: env.IG_USER_ID });
    },
    usernameOf: (id) => (token ? usernameOf(id, { token }) : Promise.resolve(null)),
    latestTemplateFrom: (id) => (token && env.IG_USER_ID ? latestTemplateFrom(id, { token, igUserId: env.IG_USER_ID }) : Promise.resolve(null)),
    unwrapLink: (url) => unwrapLink(url),
    resolve: (reel) =>
      resolveReel(reel, {
        apiKey: env.GEMINI_API_KEY,
        model: env.GEMINI_MODEL,
        fallbackModel: env.GEMINI_FALLBACK_MODEL,
        escalateModel: env.GEMINI_ESCALATE_MODEL,
        linkOk: (url) => linkExists(url),
        backupKey: env.GEMINI_BACKUP_KEY,
        search: env.GEMINI_SEARCH !== "0",
      }),
    creatorOf: (permalink) => fetchCreator(permalink, { log }),
    repoFacts: (url) => repoFacts(url),
    // Only with APIFY_TOKEN set: fetch the video through Apify and have Gemini watch it.
    watchReel: env.APIFY_TOKEN ? async (permalink) => {
      const reel = await reelFromApify(permalink, { token: env.APIFY_TOKEN });
      if (!reel?.videoUrl) return reel ? { ...reel, names: "" } : null;
      if (reel.seconds && reel.seconds > 180) return { ...reel, names: "" }; // long videos cost too much to watch
      const seen = await watchVideo(reel.videoUrl, { apiKey: env.GEMINI_API_KEY, model: env.GEMINI_MODEL || undefined });
      return { ...reel, ...seen };
    } : null,
    // Only with APIFY_TOKEN set: the creator's bio links and what their bio pages list.
    creatorPage: env.APIFY_TOKEN ? (username) => creatorPage(username, { token: env.APIFY_TOKEN }) : null,
    recreate: env.GEMINI_API_KEY ? (r) => recreateResource(r, { apiKey: env.GEMINI_API_KEY, model: env.GEMINI_MODEL || undefined }) : null,
    lookup: s ? (key) => sheet.lookupReel(key, s) : noSheet("lookup", null),
    findLinks: s ? (keys) => sheet.findLinks(keys, s) : noSheet("link check", []),
    unlocked: s ? (creator, keyword) => sheet.unlocked(creator, keyword, s) : noSheet("unlocked check", null),
    pendingGated: s ? (creator) => sheet.pendingGated(creator, s) : noSheet("pending check", null),
    append: s ? (row) => sheet.appendRow(row, s) : (row) => { log(`(no SHEET_URL) would log row: ${JSON.stringify(row)}`); return Promise.resolve(); },
    addReelKey: s ? (n, key) => sheet.addReelKey(n, key, s) : noSheet("add reel key"),
    updateRow: s ? (n, fields) => sheet.updateRow(n, fields, s) : noSheet("update"),
  };
}
