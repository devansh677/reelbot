// Instagram helpers: send a DM reply, and look up a reel's creator handle.

const GRAPH_VERSION = "v25.0";
export const MAX_TEXT_BYTES = 1000; // Instagram's limit for one text message

/** Send a text DM. Instagram-login tokens (IG…) use graph.instagram.com; others graph.facebook.com. */
// With a unified-login (EAA…) token, /me is the Facebook user, so messages go to the
// Instagram account's own id (IG_USER_ID) instead.
export async function sendText(recipientId, text, { token, igUserId, fetchImpl = fetch, timeoutMs = 15000 }) {
  const host = token.startsWith("IG") ? "graph.instagram.com" : "graph.facebook.com";
  const res = await fetchImpl(`https://${host}/${GRAPH_VERSION}/${igUserId || "me"}/messages`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
    body: JSON.stringify({ recipient: { id: recipientId }, message: { text: fitBytes(text, MAX_TEXT_BYTES) } }),
    signal: AbortSignal.timeout(timeoutMs),
  });
  const body = await res.text();
  if (!res.ok) throw new Error(`Instagram send failed ${res.status}: ${body.slice(0, 300)}`);
  return JSON.parse(body);
}

/** Cut a string so its UTF-8 size is at most `max` bytes, without splitting a character. */
export function fitBytes(text, max) {
  const enc = new TextEncoder();
  if (enc.encode(text).length <= max) return text;
  let out = "";
  for (const ch of text) {
    if (enc.encode(out + ch + "…").length > max) break;
    out += ch;
  }
  return out + "…";
}

/**
 * The webhook doesn't include the creator. Instagram's public oEmbed endpoint does,
 * without a login. Best effort: returns null on any failure.
 */
export async function fetchCreator(permalink, { fetchImpl = fetch, timeoutMs = 5000 } = {}) {
  if (!permalink) return null;
  try {
    const res = await fetchImpl(
      `https://www.instagram.com/api/v1/oembed/?url=${encodeURIComponent(permalink)}`,
      { headers: { "user-agent": "Mozilla/5.0" }, signal: AbortSignal.timeout(timeoutMs) },
    );
    if (!res.ok) return null;
    const data = await res.json();
    return data.author_name || null;
  } catch {
    return null;
  }
}

/** Instagram username of someone who messaged the account (User Profile API). */
export async function usernameOf(igsid, { token, fetchImpl = fetch, timeoutMs = 10000 }) {
  const host = token.startsWith("IG") ? "graph.instagram.com" : "graph.facebook.com";
  const res = await fetchImpl(`https://${host}/${GRAPH_VERSION}/${encodeURIComponent(igsid)}?fields=username`, {
    headers: { authorization: `Bearer ${token}` },
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) throw new Error(`username lookup failed ${res.status}: ${(await res.text()).slice(0, 200)}`);
  return (await res.json()).username ?? null;
}

/**
 * The newest button message (generic template) a creator sent the account, read back from
 * the Conversations API: the webhook's copy of these is thin. Returns
 * { title, links: [{ title, url }], buttons: [title of each tap-to-reply button] } or null.
 */
export async function latestTemplateFrom(userId, { token, igUserId, fetchImpl = fetch, timeoutMs = 10000 }) {
  const host = token.startsWith("IG") ? "graph.instagram.com" : "graph.facebook.com";
  const get = async (path) => {
    const res = await fetchImpl(`https://${host}/${GRAPH_VERSION}/${path}`, {
      headers: { authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) throw new Error(`conversation read failed ${res.status}: ${(await res.text()).slice(0, 200)}`);
    return res.json();
  };
  // The user_id filter is ignored for unified-login tokens, so find the chat among the
  // newest ones (the creator just wrote, so theirs is near the top).
  const convs = await get(`${igUserId}/conversations?platform=instagram&fields=participants&limit=10`);
  const convId = (convs.data ?? []).find((c) => (c.participants?.data ?? []).some((p) => p.id === String(userId)))?.id;
  if (!convId) return null;
  const msgs = await get(`${convId}/messages?fields=from,attachments&limit=5`);
  for (const m of msgs.data ?? []) {
    if (m.from?.id !== String(userId)) continue;
    const t = (m.attachments?.data ?? []).map((a) => a.generic_template).find(Boolean);
    if (!t) continue;
    const cta = t.cta ?? [];
    return {
      title: t.title ?? "",
      links: cta.filter((b) => b.url).map((b) => ({ title: b.title ?? "", url: b.url })),
      buttons: cta.filter((b) => !b.url && b.title).map((b) => b.title),
    };
  }
  return null;
}
