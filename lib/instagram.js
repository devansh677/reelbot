// Instagram helpers: send a DM reply, and look up a reel's creator handle.

const GRAPH_VERSION = "v25.0";
export const MAX_TEXT_BYTES = 1000; // Instagram's limit for one text message

/** Send a text DM. Instagram-login tokens (IG…) use graph.instagram.com; others graph.facebook.com. */
// With a unified-login (EAA…) token, /me is the Facebook user, so messages go to the
// Instagram account's own id (IG_USER_ID) instead.
export async function sendText(recipientId, text, { token, igUserId, fetchImpl = fetch }) {
  const host = token.startsWith("IG") ? "graph.instagram.com" : "graph.facebook.com";
  const res = await fetchImpl(`https://${host}/${GRAPH_VERSION}/${igUserId || "me"}/messages`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
    body: JSON.stringify({ recipient: { id: recipientId }, message: { text: fitBytes(text, MAX_TEXT_BYTES) } }),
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
export async function usernameOf(igsid, { token, fetchImpl = fetch }) {
  const host = token.startsWith("IG") ? "graph.instagram.com" : "graph.facebook.com";
  const res = await fetchImpl(`https://${host}/${GRAPH_VERSION}/${encodeURIComponent(igsid)}?fields=username`, {
    headers: { authorization: `Bearer ${token}` },
  });
  if (!res.ok) throw new Error(`username lookup failed ${res.status}: ${(await res.text()).slice(0, 200)}`);
  return (await res.json()).username ?? null;
}
