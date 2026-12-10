// What the bot does with each incoming DM (PRD R1–R6).
// Every outside call comes in through `deps`, so tests can replace them.
//
// Two kinds of sender:
//  - the owner (main account) shares reels → find the resource, reply, log one row per
//    distinct resource;
//  - a creator answers a "comment to get" keyword → if we're waiting on that creator for
//    a DM-only reel, fill in the Sheet row and forward the message to the owner.

import { fitBytes, MAX_TEXT_BYTES } from "./instagram.js";
import { linkKey, isResourceLink } from "./links.js";

export const HELP_TEXT =
  "Hi! Share a reel with me and I'll find the link it promises, so you don't have to comment. 🔎";
export const UNSUPPORTED_TEXT =
  "I couldn't open that one. It may be from a private account, or Instagram didn't pass it on. Try sharing it again in a minute.";

/**
 * @param {object} msg  one report from inspectPayload()
 * @param {object} deps see lib/deps.js
 * @returns {Promise<object>} what happened, for logs and tests
 */
export async function handleMessage(msg, deps) {
  if (!msg.from) return { action: "ignored", reason: "no sender" };
  // Reels you share by hand from the resource account count only when sent to itself.
  if (msg.selfShare && msg.from !== deps.selfId) return { action: "ignored", reason: "shared by hand to someone else" };
  // Anything else "from" the account's own chat (e.g. its replies coming back) is never
  // answered, so the bot can't end up replying to itself in a loop.
  if (!msg.selfShare && deps.selfId && msg.from === deps.selfId) return { action: "ignored", reason: "own message" };
  if (deps.isOwner(msg.from)) return handleOwner(msg, deps);
  return handleOther(msg, deps);
}

// ---------- the owner shares something ----------

async function handleOwner(msg, deps) {
  const log = deps.log ?? (() => {});

  if (msg.kind === "unsupported") {
    await deps.send(msg.from, UNSUPPORTED_TEXT);
    return { action: "unsupported" };
  }
  if (!isReel(msg)) {
    await deps.send(msg.from, HELP_TEXT);
    return { action: "help" };
  }

  const reelKey = String(msg.reelId ?? msg.permalink ?? msg.caption?.slice(0, 80));

  // Same reel shared before? Send the saved answer instead of searching again.
  const saved = await safe(() => deps.lookup(reelKey), null, log, "sheet lookup");
  // A row saved after a failed lookup isn't an answer: look it up again (the Sheet
  // replaces that row on append).
  if (saved && statusWord(saved.status) !== "error") {
    await deps.send(msg.from, `You shared this one before (${saved.date}):\n\n${formatReply(fromRow(saved), { ...deps, permalink: saved.reel_link })}`);
    return { action: "repeat", reelKey };
  }

  const creator = msg.creator ?? (await deps.creatorOf(msg.permalink));
  const result = await deps.resolve({ kind: msg.kind, caption: msg.caption, permalink: msg.permalink, creator });
  log(`resolved ${reelKey}: ${result.status} (${result.model}, search ${result.searched ? "on" : "off"})${result.error ? ` ${result.error}` : ""}`);

  // Different reel, same resource? Keep the Sheet to distinct resources.
  // Only for found resources: a gated reel's links are just the creator's own pages, and
  // two different DM-only resources from one creator would share them.
  const dedupe = result.status === "found" || result.status === "partly_found";
  const links = result.resource_links ?? [];
  const known = dedupe && links.length ? await safe(() => deps.findLinks(links.map(linkKey)), [], log, "sheet link check") : [];
  const knownKeys = new Set(known.map((k) => k.linkKey));
  const newLinks = links.filter((u) => !knownKeys.has(linkKey(u)));

  if (dedupe && links.length > 0 && newLinks.length === 0) {
    const first = known[0];
    const reply = fitBytes(
      `✅ Already in your list: ${first.row.resource_name} (saved ${first.row.date}${first.row.creator ? ` from @${first.row.creator}` : ""}).\n` +
        links.map((u) => `🔗 ${u}`).join("\n"),
      MAX_TEXT_BYTES,
    );
    const sendError = await trySend(deps, msg.from, reply, log);
    await safe(() => deps.addReelKey(first.rowNumber, reelKey), null, log, "sheet add reel key");
    if (sendError) throw new Error(sendError);
    return { action: "duplicate", reelKey, rowNumber: first.rowNumber, reply };
  }

  let reply = result.status === "error"
    ? "I couldn't look this one up right now. I've saved it to your Sheet so nothing is lost."
    : formatReply(result, { ...deps, permalink: msg.permalink });
  if (known.length) {
    const names = [...new Set(known.map((k) => k.row.resource_name))].join(", ");
    reply = fitBytes(`${reply}\n\n(Some of these are already in your list: ${names}.)`, MAX_TEXT_BYTES);
  }

  // Reply first (speed matters most), then log. A logging failure must not block the reply.
  const sendError = await trySend(deps, msg.from, reply, log);

  const row = {
    date: todayInIndia(),
    reel_link: msg.permalink ?? "",
    creator: creator ?? "",
    resource_name: result.resource_name ?? "",
    resource_link: newLinks.join("\n"),
    summary: result.summary ?? result.error ?? "",
    type: result.type ?? "",
    status: sendError ? `${result.status} (reply failed)` : result.status,
    keyword: result.keyword ?? "",
    reel_key: reelKey,
    link_keys: dedupe ? newLinks.map(linkKey).join("\n") : "",
  };
  await safe(() => deps.append(row), null, log, "sheet append");

  if (sendError) throw new Error(sendError);
  return { action: "answered", reelKey, status: result.status, reply, row };
}

// ---------- someone else messages the resource account ----------

async function handleOther(msg, deps) {
  const log = deps.log ?? (() => {});
  // Never reply to strangers (it would spend the AI credit and talk to people unasked).
  // Only act if this is a creator we're waiting on for a DM-only reel.
  const username = await safe(() => deps.usernameOf(msg.from), null, log, "username lookup");
  if (!username) return { action: "ignored", reason: "unknown sender" };
  const pending = await safe(() => deps.pendingGated(username), null, log, "sheet pending check");
  if (!pending) return { action: "ignored", reason: `no DM-only reel waiting on @${username}` };

  const urls = (msg.urls ?? []).filter(isResourceLink);
  const owner = deps.ownerId;
  const text = (msg.text ?? "").trim();
  const forward = fitBytes(
    [
      `📬 @${username} replied about "${pending.row.resource_name}":`,
      text ? `"${text}"` : null,
      ...urls.map((u) => `🔗 ${u}`),
      urls.length ? null : "(No link yet: they may want you to follow them, or tap a button in their DM. Check @" + (deps.resourceHandle || "the resource account") + "'s inbox.)",
    ].filter(Boolean).join("\n"),
    MAX_TEXT_BYTES,
  );
  const sendError = owner ? await trySend(deps, owner, forward, log) : "no owner id";

  if (urls.length) {
    await safe(
      () => deps.updateRow(pending.rowNumber, {
        resource_link: urls.join("\n"),
        link_keys: urls.map(linkKey).join("\n"),
        // Instagram only lets the bot message you within 24h of your last message.
        status: sendError ? "found (via creator DM, not forwarded)" : "found (via creator DM)",
      }),
      null, log, "sheet update",
    );
  }
  return { action: "forwarded", username, rowNumber: pending.rowNumber, links: urls.length, sendError };
}

// ---------- helpers ----------

// "found (via creator DM)", "gated (reply failed)" → "found", "gated".
const statusWord = (s) => String(s ?? "").trim().split(/\s/)[0];
const todayInIndia = () => new Date().toLocaleDateString("en-CA", { timeZone: "Asia/Kolkata" });

const isReel = (m) => ["ig_reel", "reel", "share", "ig_post"].includes(m.kind) && Boolean(m.caption);

async function safe(fn, fallback, log, what) {
  try { return await fn(); } catch (e) { log(`${what} failed: ${e.message}`); return fallback; }
}

async function trySend(deps, to, text, log) {
  try { await deps.send(to, text); return null; } catch (e) { log(`send failed: ${e.message}`); return e.message; }
}

function fromRow(r) {
  return {
    resource_name: r.resource_name,
    resource_links: String(r.resource_link ?? "").split("\n").filter(Boolean),
    summary: r.summary,
    status: statusWord(r.status),
    keyword: r.keyword,
  };
}

/** The DM text: name, one-line summary, links. Kept under Instagram's 1,000-byte limit. */
export function formatReply(r, { resourceHandle, permalink } = {}) {
  const name = String(r.resource_name || "this reel").replace(/\s*\(likely\)/gi, "");
  const links = r.resource_links ?? [];
  const lines = [];

  if (r.status === "gated" || (r.status === "not_found" && links.length === 0)) {
    lines.push(r.status === "gated" ? `🔒 ${name}` : `🤷 Couldn't find this one on the web.`);
    if (r.summary) lines.push(r.summary);
    links.forEach((u) => lines.push(`🔗 ${u}`));
    if (!r.keyword) return fitBytes(lines.join("\n"), MAX_TEXT_BYTES);
    // Instagram won't let a bot comment on someone else's reel, so make the manual step
    // quick: reel link, then the keyword alone on the last line (easy to copy). This tail
    // is never cut; the name, summary and links get whatever room is left.
    const from = resourceHandle ? ` as @${resourceHandle}` : "";
    const tail = [
      "",
      `To get it: open the reel${from}, comment the word below, and I'll forward the creator's DM here and save it.`,
      permalink ? `🎬 ${permalink}` : null,
      r.keyword,
    ].filter((l) => l !== null).join("\n");
    const room = MAX_TEXT_BYTES - new TextEncoder().encode(`\n${tail}`).length;
    return fitBytes(lines.join("\n"), Math.max(room, 0)) + `\n${tail}`;
  }

  lines.push(`📌 ${name}`);
  if (r.summary) lines.push(r.summary);
  if (r.status === "partly_found") lines.push("(Found some of it; the rest may be DM-only.)");

  let text = lines.join("\n");
  let shown = 0;
  for (const u of links) {
    const next = `${text}\n🔗 ${u}`;
    const rest = links.length - shown - 1;
    const tail = rest > 0 ? `\n+${rest} more in your Sheet` : "";
    if (new TextEncoder().encode(next + tail).length > MAX_TEXT_BYTES) break;
    text = next;
    shown++;
  }
  if (shown < links.length) text += `\n+${links.length - shown} more in your Sheet`;
  return fitBytes(text, MAX_TEXT_BYTES);
}
