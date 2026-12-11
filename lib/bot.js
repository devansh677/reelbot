// What the bot does with each incoming DM (PRD R1–R6).
// Every outside call comes in through `deps`, so tests can replace them.
//
// Two kinds of sender:
//  - the owner (main account) shares reels → find the resource, reply, log one row per
//    distinct resource;
//  - a creator answers a "comment to get" keyword → forward their links to you and save
//    them (fills the waiting row, or adds one); see handleOther.

import { fitBytes, MAX_TEXT_BYTES } from "./instagram.js";
import { linkKey, isResourceLink } from "./links.js";

export const HELP_TEXT =
  "Hi! Share a reel with me and I'll find the link it promises, so you don't have to comment. 🔎";
export const NO_CAPTION_TEXT =
  "This reel has no caption, so I can't tell what it offers. If it names something on screen, send me the name as text.";
export const UNSUPPORTED_TEXT =
  "I couldn't open that one. It may be from a private account, or Instagram didn't pass it on. Try sharing it again in a minute.";

/**
 * @param {object} msg  one report from inspectPayload()
 * @param {object} deps see lib/deps.js
 * @returns {Promise<object>} what happened, for logs and tests
 */
export async function handleMessage(msg, deps) {
  if (!msg.from) return { action: "ignored", reason: "no sender" };
  // Meta sometimes delivers a message twice: answer it once.
  if (msg.mid && deps.firstSeen && !deps.firstSeen(msg.mid)) return { action: "ignored", reason: "already handled" };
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
  if (REEL_KINDS.includes(msg.kind) && !msg.caption) {
    await deps.send(msg.from, NO_CAPTION_TEXT);
    return { action: "no caption" };
  }
  if (!REEL_KINDS.includes(msg.kind)) {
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

  let creator = msg.creator ?? (await deps.creatorOf(msg.permalink));
  let result = await deps.resolve({ kind: msg.kind, caption: msg.caption, permalink: msg.permalink, creator });
  logResolved(log, reelKey, result);

  // Caption not enough? Watch the video (it often names the tool on screen or out loud),
  // then look it up again with what was seen. Only for reels the caption didn't solve.
  // Also when the answer is only a guess that fits the topic: a caption like "Comment X"
  // plus hashtags names nothing, and the video usually does.
  // Someone already unlocked this creator's keyword (on another reel, or by commenting)?
  // Send that link: no comment, no waiting. Checked again once the video names the creator.
  let unlockChecked = false;
  const tryUnlocked = async () => {
    if (unlockChecked || result.status !== "gated" || !result.keyword || !creator || !deps.unlocked) return null;
    unlockChecked = true;
    const hit = await safe(() => deps.unlocked(creator, result.keyword), null, log, "sheet unlocked check");
    if (!hit) return null;
    const reply = fitBytes(`🔓 Unlocked before (${hit.row.date}), no comment needed:\n\n${formatReply(fromRow(hit.row), { ...deps, permalink: msg.permalink })}`, MAX_TEXT_BYTES);
    const sendError = await trySend(deps, msg.from, reply, log);
    await safe(() => deps.addReelKey(hit.rowNumber, reelKey), null, log, "sheet add reel key");
    if (sendError) throw new Error(sendError);
    log(`unlocked ${reelKey}: reused row ${hit.rowNumber}`);
    return { action: "unlocked", reelKey, rowNumber: hit.rowNumber, reply };
  };
  const early = await tryUnlocked();
  if (early) return early;

  const unsure = result.status !== "found" || result.named === false;
  let seen = null;
  let context = msg.caption;
  if (deps.watchReel && msg.permalink && unsure && result.status !== "error") {
    await trySend(deps, msg.from, "🎬 Checking the video for this one… (about 30 s)", log);
    seen = await safe(() => deps.watchReel(msg.permalink), null, log, "video read");
    if (seen) {
      creator = creator || seen.creator || null;
      log(`video ${reelKey}: ${seen.names ? seen.names.replace(/\n/g, " | ") : "nothing named"}${seen.comments ? `; comments: ${seen.comments.split("\n").length}` : ""}${seen.usage ? ` (tokens in ${seen.usage.in} out ${seen.usage.out})` : ""}`);
      if (seen.names || seen.comments) {
        const caption = [
          seen.caption || msg.caption || "",
          seen.names && `[Named in the video, read by a model; may contain small spelling slips]\n${seen.names}`,
          seen.comments && `[Comments on the reel; the creator's own often hold the link]\n${seen.comments}`,
        ].filter(Boolean).join("\n\n");
        context = caption;
        const second = await deps.resolve({ kind: msg.kind, caption, permalink: msg.permalink, creator });
        logResolved(log, reelKey, second, " after video");
        const guessReplaced = result.named === false && second.named !== false && (second.status === "found" || second.status === "partly_found");
        if (guessReplaced || betterThan(second, result)) result = { ...second, fromVideo: true };
      }
    }
  }

  const late = await tryUnlocked();
  if (late) return late;

  // Still DM-only or not found? The creator's link-in-bio page often lists every free
  // resource they give away.
  if (deps.creatorPage && creator && (result.status === "gated" || result.status === "not_found")) {
    const page = await safe(() => deps.creatorPage(creator), "", log, "bio page");
    log(`bio ${reelKey}: ${page ? `${page.split("\n").length} lines` : "nothing"}`);
    // Only worth another lookup when the page lists links, not just a bio line.
    if (/https?:\/\//.test(page)) {
      const caption = [
        context || "",
        `[The creator's link-in-bio page, read just now. Use one of these links only if its title clearly matches this reel's resource or keyword${result.keyword ? ` (${result.keyword})` : ""}; otherwise answer as before]\n${page}`,
      ].join("\n\n");
      const third = await deps.resolve({ kind: msg.kind, caption, permalink: msg.permalink, creator });
      logResolved(log, reelKey, third, " after bio");
      if (betterThan(third, result)) result = { ...third, fromBio: true };
    }
  }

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
      `✅ Already in your Sheet: ${first.row.resource_name} (saved ${first.row.date}${first.row.creator ? ` from @${first.row.creator}` : ""}).\n` +
        links.map((u) => `🔗 ${u}`).join("\n"),
      MAX_TEXT_BYTES,
    );
    const sendError = await trySend(deps, msg.from, reply, log);
    await safe(() => deps.addReelKey(first.rowNumber, reelKey), null, log, "sheet add reel key");
    if (sendError) throw new Error(sendError);
    return { action: "duplicate", reelKey, rowNumber: first.rowNumber, reply };
  }

  // Real numbers for a GitHub repo, so the verdict isn't only the model's impression.
  if (deps.repoFacts && (result.status === "found" || result.status === "partly_found")) {
    // Only for a reel about one repo: the first repo's stars would mislead on a list.
    const ghLinks = (result.resource_links ?? []).filter((u) => /github\.com\//i.test(u));
    const repoLink = (result.resource_links ?? []).length <= 2 && ghLinks.length === 1 ? ghLinks[0] : null;
    const facts = repoLink ? await safe(() => deps.repoFacts(repoLink), null, log, "github facts") : null;
    if (facts) result = { ...result, facts };
  }

  let reply = result.status === "error"
    ? "I couldn't look this one up right now. It's saved in your Sheet. Share the reel again in a few minutes and I'll try again."
    : formatReply(result, { ...deps, permalink: msg.permalink });
  if (known.length) {
    const names = [...new Set(known.map((k) => k.row.resource_name))].join(", ");
    reply = fitBytes(`${reply}\n\n(Some of these are already in your Sheet: ${names}.)`, MAX_TEXT_BYTES);
  }

  // Reply first (speed matters most), then log. A logging failure must not block the reply.
  const sendError = await trySend(deps, msg.from, reply, log);

  // A DM-only prompt or template: send our own version made from the video right away,
  // so there's no waiting on the creator (their original still comes if you comment).
  const promptLike = result.type === "prompt" || /\b(prompts?|templates?|checklist|cheat ?sheet)\b/i.test(result.resource_name ?? "");
  if (!sendError && result.status === "gated" && promptLike && seen?.notes && deps.recreate) {
    const own = await safe(() => deps.recreate({ name: result.resource_name, caption: msg.caption, notes: seen.notes }), "", log, "recreate");
    if (own) await trySend(deps, msg.from, fitBytes(`✍️ Don't want to wait? Here's a version made from the reel:\n\n${own}`, MAX_TEXT_BYTES), log);
  }

  const row = {
    date: todayInIndia(),
    reel_link: msg.permalink ?? "",
    creator: creator ?? "",
    resource_name: result.resource_name ?? "",
    resource_link: newLinks.join("\n"),
    // The verdict is kept with the summary, so a repeat reel gets it back from the Sheet.
    summary: [result.summary ?? result.error ?? "", verdictLine(result)].filter(Boolean).join("\n"),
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

// A creator's reply to "comment X to get it". Strangers are never answered (that would spend
// the AI credit and talk to people unasked). A creator's message is passed on to you and
// saved when a DM-only reel from them is waiting, or when it is a button message (their DM
// tool answering a comment you made, even on a reel you never shared with the bot).
async function handleOther(msg, deps) {
  const log = deps.log ?? (() => {});
  const username = await safe(() => deps.usernameOf(msg.from), null, log, "username lookup");
  if (!username) return { action: "ignored", reason: "unknown sender" };

  // Button messages (ManyChat and the like) arrive thin in the webhook: read the full one back.
  const template = msg.kind !== "text" && deps.latestTemplateFrom
    ? await safe(() => deps.latestTemplateFrom(msg.from), null, log, "creator message read")
    : null;
  const raw = [...new Set([...(msg.urls ?? []), ...(template?.links ?? []).map((l) => l.url)])];
  const unwrapped = await Promise.all(raw.map((u) => (deps.unwrapLink ? safe(() => deps.unwrapLink(u), u, log, "link unwrap") : u)));
  const urls = [...new Set(unwrapped.filter(isResourceLink))];
  const buttons = template?.buttons ?? [];
  const text = (msg.text ?? "").trim() || (template?.title ?? "").trim();

  let pending = await safe(() => deps.pendingGated(username), null, log, "sheet pending check");
  // The creator's name is sometimes unknown when the reel is saved (Instagram refuses the
  // lookup from the server). Then a button message or link from a creator goes to the
  // latest DM-only reel with no creator from the last 3 days: you comment right after the
  // bot's reply, so that's the one they're answering. Plain text never takes this path.
  if (!pending && (urls.length || (template && buttons.length))) {
    const blank = await safe(() => deps.pendingGated(""), null, log, "sheet pending check");
    if (blank && isRecent(blank.row.date, 3)) pending = blank;
  }
  // With no reel waiting, only a creator's button message counts (what DM tools send after
  // a comment); plain text from anyone else, links or not, is left alone.
  if (!pending && !(template && (urls.length || buttons.length))) {
    return { action: "ignored", reason: `no DM-only reel waiting on @${username}, and not a button message with links` };
  }

  // Save: fill the waiting row, or add a new one for a resource that isn't in the Sheet yet.
  let rowNumber = pending?.rowNumber ?? null;
  let saved = "";
  if (urls.length) {
    const keys = urls.map(linkKey);
    if (pending) {
      saved = "update";
    } else {
      const known = await safe(() => deps.findLinks(keys), [], log, "sheet link check");
      if (known.length) { saved = "already"; rowNumber = known[0].rowNumber; }
      else saved = "new";
    }
  }

  const name = pending?.row.resource_name || headline(text) || `@${username}'s resource`;
  const chat = `https://ig.me/m/${username}`;

  // No link yet, only a step ("tap Send me the link", "reply YES")? Take it for you: the
  // creator wrote first, so answering is allowed. Not for "follow me first": a follow can't
  // be done for you. At most twice an hour per creator, so two bots can't loop.
  let answered = null;
  const step = urls.length ? null : nextStep(text, buttons);
  if (step && !/\bfollow/i.test(text) && mayAnswer(username)) {
    const err = await trySend(deps, msg.from, step, log);
    if (!err) answered = step;
  }
  const lines = [
    pending ? `📬 @${username} replied about "${name}":` : `📬 @${username} sent you "${name}":`,
    ...urls.map((u) => `🔗 ${u}`),
  ];
  if (!urls.length) {
    lines.push(text ? `"${fitBytes(text, 300)}"` : null);
    if (answered) lines.push(`🤖 I answered "${answered}" for you. The link should follow here in a minute; if not, tap it in their chat: ${chat}`);
    else if (/\bfollow/i.test(text)) lines.push(`👉 No link yet: they want a follow first. Follow @${username}, then ${buttons.length ? `tap "${buttons[0]}"` : "answer"} in their chat: ${chat}`);
    else if (buttons.length) lines.push(`👉 No link yet: tap "${buttons[0]}" in their chat and I'll catch it: ${chat}`);
    else lines.push(`(No link yet. Their chat: ${chat})`);
  }
  if (saved === "update" || saved === "new") lines.push("✅ Saved to your Sheet.");
  if (saved === "already") lines.push("✅ Already in your Sheet.");
  const forward = fitBytes(lines.filter(Boolean).join("\n"), MAX_TEXT_BYTES);

  // To the resource account's own chat (the comment was made from there); if that fails,
  // to your main account (only works within 24h of its last message to the bot).
  let to = deps.selfId || deps.ownerId;
  let sendError = to ? await trySend(deps, to, forward, log) : "no chat to forward to";
  if (sendError && deps.selfId && deps.ownerId && to !== deps.ownerId) {
    to = deps.ownerId;
    sendError = await trySend(deps, to, forward, log);
  }
  const status = sendError ? "found (via creator DM, not forwarded)" : "found (via creator DM)";

  if (saved === "update") {
    await safe(
      () => deps.updateRow(pending.rowNumber, {
        resource_link: urls.join("\n"), link_keys: urls.map(linkKey).join("\n"), status,
        ...(pending.row.creator ? {} : { creator: username }),
      }),
      null, log, "sheet update",
    );
  } else if (saved === "new") {
    const res = await safe(() => deps.append({
      date: todayInIndia(),
      reel_link: "",
      creator: username,
      resource_name: name,
      resource_link: urls.join("\n"),
      summary: fitBytes(text, 300),
      type: "",
      status,
      keyword: "",
      reel_key: `dm:${username}:${linkKey(urls[0])}`,
      link_keys: urls.map(linkKey).join("\n"),
    }), null, log, "sheet append");
    rowNumber = res?.rowNumber ?? null;
  }
  return { action: "forwarded", username, rowNumber, links: urls.length, saved: saved || "nothing", to, sendError, answered };
}

/** What to send back for a creator's step: their first button, or a word they ask for. */
export function nextStep(text, buttons = []) {
  if (buttons.length) return buttons[0];
  const m = String(text ?? "").match(/\b(?:reply|type|send|respond|answer|dm)(?:\s+(?:with|me|us|back))*\s+(?:["“'‘]([^"”'’\n]{1,30})["”'’]|([A-Z0-9]{2,20})\b)/i);
  const word = m?.[1] ?? m?.[2];
  // A word they ask for is quoted or in capitals ("reply YES"), not a plain word.
  if (!word || (!m[1] && word !== word.toUpperCase())) return null;
  return word.trim();
}

const answeredAt = new Map();
function mayAnswer(username, now = Date.now()) {
  const recent = (answeredAt.get(username) ?? []).filter((t) => now - t < 3600000);
  if (recent.length >= 2) return false;
  answeredAt.set(username, [...recent, now]);
  return true;
}

/** True when a Sheet date ("2026-12-11") is within the last `days` days (India time). */
function isRecent(date, days) {
  const t = Date.parse(`${String(date ?? "").slice(0, 10)}T00:00:00+05:30`);
  return Number.isFinite(t) && Date.now() - t <= (days + 1) * 86400000;
}

/** A short name from a creator's message: its first sentence, at most 60 characters. */
function headline(text) {
  const first = String(text ?? "").split(/(?<=[.!?:])\s|\n/)[0].trim()
    .replace(/^(here'?s|here is|this is)\s+(the|your|my)\s+/i, "")
    .replace(/[.!:]+$/, "");
  const name = first.charAt(0).toUpperCase() + first.slice(1);
  return name.length > 60 ? `${name.slice(0, 57).trimEnd()}…` : name;
}

// ---------- helpers ----------

// "found (via creator DM)", "gated (reply failed)" → "found", "gated".
const statusWord = (s) => String(s ?? "").trim().split(/\s/)[0];
const todayInIndia = () => new Date().toLocaleDateString("en-CA", { timeZone: "Asia/Kolkata" });

const REEL_KINDS = ["ig_reel", "reel", "share", "ig_post"];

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
function logResolved(log, reelKey, result, note = "") {
  log(`resolved ${reelKey}${note}: ${result.status} (${result.model}, search ${result.searched ? "on" : "off"}${result.escalated ? ", escalated" : ""}${result.backupKey ? ", backup key" : ""}${result.droppedLinks ? `, dropped ${result.droppedLinks} dead link(s)` : ""}${result.usage ? `, tokens in ${result.usage.in} out ${result.usage.out} think ${result.usage.think}` : ""})${result.error ? ` ${result.error}` : ""}`);
}

const RANK = { found: 4, partly_found: 3, gated: 2, not_found: 1, error: 0 };
const betterThan = (a, b) => (RANK[a.status] ?? 0) > (RANK[b.status] ?? 0) ||
  ((RANK[a.status] ?? 0) === (RANK[b.status] ?? 0) && (a.resource_links ?? []).length > (b.resource_links ?? []).length);

const VERDICT = { yes: "👍 Worth it", maybe: "🤔 Maybe", no: "👎 Skip" };

/** "👍 Worth it: solid and free · ⭐ 12k · updated 3d ago", or "" when there is neither. */
export function verdictLine(r) {
  const verdict = VERDICT[r.worth_it] ? (r.verdict ? `${VERDICT[r.worth_it]}: ${r.verdict}` : VERDICT[r.worth_it]) : "";
  return [verdict, r.facts].filter(Boolean).join(" · ");
}

/** A list of many names becomes "17 tools: A, B, C…" so the first line stays short. */
export function shortName(raw, linkCount = 0) {
  const name = String(raw || "this reel").replace(/\s*\(likely\)/gi, "").trim();
  const parts = name.split(/\s*,\s*/).filter(Boolean);
  if (parts.length >= 4 || name.length > 70) {
    const n = Math.max(parts.length, linkCount);
    const head = parts.slice(0, 3).join(", ");
    return `${n} tools: ${head.length > 60 ? head.slice(0, 59) + "…" : head}${parts.length > 3 ? "…" : ""}`;
  }
  return name;
}

export function formatReply(r, { resourceHandle, permalink } = {}) {
  const name = shortName(r.resource_name, (r.resource_links ?? []).length);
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
      `Comment the word below on the reel${from}. I'll catch their DM and send it here.`,
      permalink ? `🎬 ${permalink}` : null,
      r.keyword,
    ].filter((l) => l !== null).join("\n");
    const room = MAX_TEXT_BYTES - new TextEncoder().encode(`\n${tail}`).length;
    return fitBytes(lines.join("\n"), Math.max(room, 0)) + `\n${tail}`;
  }

  lines.push(`📌 ${name}`);
  if (r.summary) lines.push(r.summary);
  if (r.status === "partly_found") lines.push("(Found part of it. The rest may only come by DM from the creator.)");
  const v = verdictLine(r);
  if (v) lines.push(v);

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
