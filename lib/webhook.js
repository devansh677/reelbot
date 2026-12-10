// Week 1 webhook test: shared logic for the local server and the hosted function.
// It verifies Meta's webhook handshake, checks the payload signature, and reports
// whether each shared reel arrived with usable data (PRD R1 / blocking question 1).

import crypto from "node:crypto";
import { extractUrls } from "./links.js";

// Attachment types Meta uses for a shared reel or post in a DM. Logged raw regardless,
// so an unexpected type still shows up in the output.
const REEL_TYPES = new Set(["ig_reel", "reel", "share", "ig_post"]);

/**
 * Handle one webhook request.
 * @param {{method: string, url: string, headers: Record<string,string|undefined>, rawBody: string}} req
 * @param {{verifyToken?: string, appSecret?: string}} env
 * @returns {{status: number, body: string, reports: object[]}}
 */
export function handleWebhook(req, env) {
  if (req.method === "GET") return verifySubscription(req.url, env.verifyToken);
  if (req.method !== "POST") return { status: 405, body: "method not allowed", reports: [] };

  if (env.appSecret && !signatureValid(req.rawBody, req.headers["x-hub-signature-256"], env.appSecret)) {
    return { status: 401, body: "bad signature", reports: [] };
  }

  let payload;
  try {
    payload = JSON.parse(req.rawBody);
  } catch {
    return { status: 400, body: "invalid json", reports: [] };
  }
  // Always answer 200 quickly: Meta retries and eventually disables webhooks that fail.
  return { status: 200, body: "EVENT_RECEIVED", reports: inspectPayload(payload), echoes: listEchoes(payload) };
}

function verifySubscription(url, verifyToken) {
  const params = new URL(url, "http://localhost").searchParams;
  const ok =
    params.get("hub.mode") === "subscribe" &&
    verifyToken &&
    params.get("hub.verify_token") === verifyToken;
  return ok
    ? { status: 200, body: params.get("hub.challenge") ?? "", reports: [] }
    : { status: 403, body: "verification failed", reports: [] };
}

export function signatureValid(rawBody, header, appSecret) {
  if (!header || !header.startsWith("sha256=")) return false;
  const expected = crypto.createHmac("sha256", appSecret).update(rawBody, "utf8").digest("hex");
  const given = header.slice("sha256=".length);
  if (!/^[0-9a-f]{64}$/i.test(given)) return false; // a non-hex value would make timingSafeEqual throw
  return crypto.timingSafeEqual(Buffer.from(given, "hex"), Buffer.from(expected, "hex"));
}

/** Summarise every message in a webhook payload. Pure function, so it can be tested. */
export function inspectPayload(payload) {
  const reports = [];
  for (const entry of payload?.entry ?? []) {
    // Real DMs usually arrive in entry.messaging; Meta's dashboard test (and some
    // subscriptions) send them as entry.changes[{field: "messages", value: event}].
    const events = [
      ...(entry.messaging ?? []),
      ...(entry.changes ?? []).filter((c) => c.field === "messages").map((c) => c.value),
    ];
    for (const event of events) {
      const msg = event.message;
      if (!msg) {
        reports.push({ kind: "non-message event", keys: Object.keys(event) });
        continue;
      }
      if (msg.is_echo) {
        // The account's own messages come back as echoes: the bot's replies and anything
        // shared by hand. Instagram doesn't mark which is which (no app_id on API sends),
        // but the bot only ever sends text, so only reels are taken. A reel shared by hand is
        // reported as coming from the chat it went to, marked selfShare; the bot only acts
        // on it when that chat is the account's own (you sent the reel to yourself).
        const reels = (msg.attachments ?? []).filter((a) => REEL_TYPES.has(a.type));
        if (msg.app_id || reels.length === 0 || !event.recipient?.id) continue;
        for (const att of reels) {
          reports.push({ from: event.recipient.id, mid: msg.mid, timestamp: event.timestamp, selfShare: true, ...inspectAttachment(att) });
        }
        continue;
      }

      const base = { from: event.sender?.id, mid: msg.mid, timestamp: event.timestamp };
      const attachments = msg.attachments ?? [];

      if (msg.is_unsupported) {
        reports.push({ ...base, kind: "unsupported", verdict: "UNSUPPORTED (message flagged is_unsupported)" });
        continue;
      }
      const reels = attachments.filter((a) => REEL_TYPES.has(a.type));
      if (reels.length === 0) {
        // One report per message (text, link cards, buttons…), with every link in it,
        // so a creator's DM with text plus a button is handled once.
        const kind = attachments[0]?.type ?? "text";
        reports.push({
          ...base,
          kind,
          text: msg.text,
          urls: extractUrls({ text: msg.text, attachments }),
          verdict: kind === "text" ? "NOT A REEL (plain text)" : `NOT A REEL (attachment type "${kind}")`,
        });
        continue;
      }
      for (const att of reels) {
        reports.push({ ...base, ...inspectAttachment(att) });
      }
    }
  }
  return reports;
}

function inspectAttachment(att) {
  const p = att.payload ?? {};
  if (!REEL_TYPES.has(att.type)) {
    return { kind: att.type, verdict: `NOT A REEL (attachment type "${att.type}")` };
  }
  const found = {
    caption: p.title ?? p.caption ?? null,
    videoUrl: p.url ?? null,
    reelId: p.reel_video_id ?? p.ig_post_media_id ?? p.id ?? null,
    creator: p.username ?? p.owner?.username ?? null,
  };
  // For ig_reel, payload.url is the reel's instagram.com page; for ig_post it's a CDN image.
  const permalink = /^https:\/\/(www\.)?instagram\.com\//.test(p.url ?? "") ? p.url : null;
  const missing = Object.entries(found)
    .filter(([, v]) => !v)
    .map(([k]) => k);
  const usable = Boolean(found.videoUrl) && Boolean(found.caption);
  return {
    kind: att.type,
    ...found,
    permalink,
    missing,
    payloadKeys: Object.keys(p),
    verdict: usable
      ? `USABLE (caption + video link)${missing.length ? `; missing: ${missing.join(", ")}` : ""}`
      : `NOT USABLE; missing: ${missing.join(", ")}`,
  };
}

/**
 * Messages the account itself sent (Instagram calls them echoes): the bot's replies, or
 * something typed or shared by hand from the resource account. Only logged, never acted
 * on; lets us see what arrives when the account shares a reel, e.g. to itself.
 */
export function listEchoes(payload) {
  const out = [];
  for (const entry of payload?.entry ?? []) {
    for (const event of [...(entry.messaging ?? []), ...(entry.changes ?? []).map((c) => c.value)]) {
      const msg = event?.message;
      if (!msg?.is_echo) continue;
      out.push({
        from: event.sender?.id,
        to: event.recipient?.id,
        types: (msg.attachments ?? []).map((a) => a.type),
        hasText: Boolean(msg.text),
        app: msg.app_id ?? null,
      });
    }
  }
  return out;
}

/** One readable block per report, for logs. */
export function formatReports(reports) {
  return reports
    .map((r) =>
      [
        `── ${r.verdict ?? r.kind}`,
        `   type: ${r.kind}   from: ${r.from ?? "?"}`,
        r.caption ? `   caption: ${truncate(r.caption, 120)}` : null,
        r.videoUrl ? `   video: ${truncate(r.videoUrl, 120)}` : null,
        r.reelId ? `   reel id: ${r.reelId}` : null,
        r.creator ? `   creator: ${r.creator}` : null,
        r.payloadKeys ? `   payload keys: ${r.payloadKeys.join(", ")}` : null,
        r.text ? `   text: ${truncate(r.text, 120)}` : null,
      ]
        .filter(Boolean)
        .join("\n"),
    )
    .join("\n");
}

const truncate = (s, n) => (s.length > n ? `${s.slice(0, n)}…` : s);
