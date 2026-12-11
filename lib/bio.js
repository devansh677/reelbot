// The creator's link-in-bio page (Linktree, Beacons, Stan, their own site…). Creators often
// list every free resource there, so a "DM only" resource may be one tap away.
//  1. Apify's official Instagram profile scraper gives the bio links (about $0.0026 a
//     profile). The bot's own server can't read Instagram profiles: it gets refused.
//  2. Each bio page is fetched directly and its links are listed with their titles.

const APIFY_PROFILE =
  "https://api.apify.com/v2/acts/apify~instagram-profile-scraper/run-sync-get-dataset-items?timeout=50";
const MAX_PAGE_BYTES = 2 * 1024 * 1024;
const PLATFORM = /^https?:\/\/([\w-]+\.)*(youtube\.com|youtu\.be|x\.com|twitter\.com|linkedin\.com|facebook\.com|tiktok\.com|threads\.(net|com)|instagram\.com|t\.me|wa\.me|whatsapp\.com|github\.com)(\/|$)/i;

/** {bio, urls} for a public Instagram profile, or null. */
export async function profileFromApify(username, { token, fetchImpl = fetch, timeoutMs = 60000 } = {}) {
  if (!token || !username) return null;
  const res = await fetchImpl(APIFY_PROFILE, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
    body: JSON.stringify({ usernames: [username] }),
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) throw new Error(`Apify profile ${res.status}: ${(await res.text()).slice(0, 200)}`);
  const item = (await res.json())[0];
  if (!item || item.error) throw new Error(`Apify profile: ${item?.errorDescription ?? item?.error ?? "no result"}`);
  const urls = [...(item.externalUrls ?? []).map((u) => u.url), item.externalUrl].filter((u) => /^https?:\/\//i.test(u ?? ""));
  return { bio: String(item.biography ?? "").trim(), urls: [...new Set(urls)] };
}

const decode = (s) => s
  .replace(/\\u0026/g, "&").replace(/\\\//g, "/")
  .replace(/&amp;/g, "&").replace(/&quot;/g, '"').replace(/&#39;|&#x27;/g, "'").replace(/&lt;/g, "<").replace(/&gt;/g, ">");
const clean = (s) => decode(String(s).replace(/<[^>]+>/g, " ")).replace(/\s+/g, " ").trim().slice(0, 100);

/** [{title, url}] from a page: link-list JSON (Linktree and the like) and plain <a> tags. */
export function pageLinks(html) {
  const found = [];
  const add = (title, url) => {
    url = decode(url);
    if (!/^https?:\/\//i.test(url)) return;
    found.push({ title: clean(title), url });
  };
  for (const m of html.matchAll(/"title"\s*:\s*"((?:[^"\\]|\\.){1,200})"\s*,(?:[^{}]{0,300}?,)?\s*"url"\s*:\s*"(https?:(?:[^"\\]|\\.)+)"/g)) add(m[1], m[2]);
  for (const m of html.matchAll(/"url"\s*:\s*"(https?:(?:[^"\\]|\\.)+)"\s*,(?:[^{}]{0,300}?,)?\s*"title"\s*:\s*"((?:[^"\\]|\\.){1,200})"/g)) add(m[2], m[1]);
  for (const m of html.matchAll(/<a\b[^>]*href=["'](https?:\/\/[^"']+)["'][^>]*>([\s\S]{0,600}?)<\/a>/gi)) add(m[2], m[1]);
  const seen = new Map();
  for (const l of found) {
    const prev = seen.get(l.url);
    if (!prev || (!prev.title && l.title)) seen.set(l.url, l);
  }
  return [...seen.values()]
    .filter((l) => !/\.(css|js|png|jpe?g|svg|webp|ico|woff2?)(\?|$)/i.test(l.url))
    .filter((l) => !/^https?:\/\/(www\.)?(linktr\.ee|beacons\.ai|stan\.store)\/(s\/|privacy|terms|login|signup|register|discover|blog|help)/i.test(l.url))
    .slice(0, 40);
}

/**
 * The creator's bio and the links on their bio pages, as text for the model, or "".
 * Best effort: a page that fails is skipped.
 */
export async function creatorPage(username, { token, fetchImpl = fetch } = {}) {
  const profile = await profileFromApify(username, { token, fetchImpl });
  if (!profile || (!profile.bio && !profile.urls.length)) return "";
  const lines = profile.bio ? [`Bio: ${profile.bio.replace(/\s+/g, " ").slice(0, 300)}`] : [];
  for (const url of profile.urls.slice(0, 3)) {
    lines.push(`Bio link: ${url}`);
    // A channel or profile on a big platform: its page is mostly the platform's own menu.
    if (PLATFORM.test(url)) continue;
    try {
      const res = await fetchImpl(url, {
        headers: { "user-agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126 Safari/537.36" },
        redirect: "follow",
        signal: AbortSignal.timeout(8000),
      });
      if (!res.ok) continue;
      const html = (await res.text()).slice(0, MAX_PAGE_BYTES);
      for (const l of pageLinks(html)) lines.push(`- ${l.title || "(no title)"}: ${l.url}`);
    } catch { /* skip this page */ }
  }
  return lines.join("\n").slice(0, 4000);
}
