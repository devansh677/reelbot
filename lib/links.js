// Link helpers: find links in a message, and reduce a link to a key so the same
// resource is recognised however it was written.

const URL_RE = /https?:\/\/[^\s<>"'()\]]+/g;
// Instagram's own image/video CDN links are not resources.
const CDN_RE = /^https?:\/\/([^/]*\.)?(fbcdn\.net|fbsbx\.com|cdninstagram\.com)\//;

/** Every link anywhere in a value (text, nested payloads, buttons). */
export function extractUrls(value) {
  const found = new Set();
  const walk = (v) => {
    if (typeof v === "string") for (const m of v.match(URL_RE) ?? []) found.add(m.replace(/[.,!?;:]+$/, ""));
    else if (Array.isArray(v)) v.forEach(walk);
    else if (v && typeof v === "object") Object.values(v).forEach(walk);
  };
  walk(value);
  return [...found].filter((u) => !CDN_RE.test(u));
}

/**
 * Is this link a resource worth saving? Search-result pages and Instagram pages (the
 * creator's profile, a reel) aren't: as link keys they'd make every later reel by that
 * creator look like a duplicate.
 */
export function isResourceLink(u) {
  return typeof u === "string" &&
    /^https?:\/\//.test(u) &&
    !/^https?:\/\/(www\.)?(github\.com\/search|google\.[a-z.]+\/search|bing\.com\/search)/.test(u) &&
    !/^https?:\/\/([a-z]+\.)?instagram\.com\//i.test(u) &&
    !CDN_RE.test(u);
}

// Query parameters that only track the click (utm_*, Instagram's, ManyChat's mcp_token).
const TRACKING_RE = /^(utm_|fbclid|igshid|igsh|ref$|si$|mcp_token)/i;

/** The same link without click-tracking parameters, for saving and showing. */
export function cleanLink(url) {
  let u;
  try { u = new URL(url); } catch { return url; }
  for (const p of [...u.searchParams.keys()]) if (TRACKING_RE.test(p)) u.searchParams.delete(p);
  return u.toString();
}

// Click-tracking redirects creators' DM tools use. Followed to the real page.
const REDIRECT_RE = /^https?:\/\/([a-z0-9-]+\.)?(manychat\.com\/r\b|bit\.ly\/|tinyurl\.com\/|t\.co\/|l\.instagram\.com\/|lnkd\.in\/|rebrand\.ly\/|linkly\.link\/)/i;

/**
 * Where a tracking redirect (ManyChat, bit.ly…) really goes, without tracking parameters.
 * Other links are only cleaned. Best effort: on any failure the link is kept as it is.
 */
export async function unwrapLink(url, { fetchImpl = fetch, timeoutMs = 4000 } = {}) {
  let current = url;
  for (let hop = 0; hop < 3 && REDIRECT_RE.test(current); hop++) {
    try {
      const res = await fetchImpl(current, {
        redirect: "manual",
        headers: { "user-agent": "Mozilla/5.0" },
        signal: AbortSignal.timeout(timeoutMs),
      });
      const next = res.headers.get("location");
      if (!(res.status >= 300 && res.status < 400) || !next) break;
      current = new URL(next, current).toString();
    } catch {
      break;
    }
  }
  return cleanLink(current);
}

/**
 * "https://www.GitHub.com/Owner/Repo/?utm_source=ig" and "github.com/owner/repo" give the
 * same key. GitHub repo links reduce to owner/repo, so a link to a sub-page still matches.
 */
export function linkKey(url) {
  let u;
  try { u = new URL(url); } catch { return String(url).trim().toLowerCase(); }
  const host = u.hostname.toLowerCase().replace(/^www\./, "");
  const parts = u.pathname.split("/").filter(Boolean);
  if (host === "github.com" && parts.length >= 2) return `github.com/${parts[0]}/${parts[1].replace(/\.git$/, "")}`.toLowerCase();
  for (const p of [...u.searchParams.keys()]) if (TRACKING_RE.test(p)) u.searchParams.delete(p);
  const query = u.searchParams.toString();
  return `${host}/${parts.join("/")}${query ? `?${query}` : ""}`.toLowerCase();
}

/**
 * Does this link exist? Only a clear "not found" (404/410) counts as no: sites that block
 * bots (403, 429) or don't answer in time are given the benefit of the doubt.
 */
export async function linkExists(url, { fetchImpl = fetch, timeoutMs = 6000 } = {}) {
  try {
    const res = await fetchImpl(url, {
      method: "GET",
      redirect: "follow",
      headers: { "user-agent": "Mozilla/5.0" },
      signal: AbortSignal.timeout(timeoutMs),
    });
    res.body?.cancel?.().catch?.(() => {});
    return !(res.status === 404 || res.status === 410);
  } catch {
    return true;
  }
}

/** "owner/repo" for a GitHub repo link, or null. */
export function githubRepo(url) {
  const m = String(url ?? "").match(/^https?:\/\/(?:www\.)?github\.com\/([\w.-]+)\/([\w.-]+?)(?:\.git)?(?:[/?#]|$)/i);
  if (!m || ["orgs", "topics", "search", "features", "marketplace", "sponsors", "settings"].includes(m[1].toLowerCase())) return null;
  return `${m[1]}/${m[2]}`;
}

/**
 * Real numbers for a GitHub repo from GitHub's free API: "⭐ 12.3k · updated 3d ago"
 * (plus "· archived"). Best effort: null on any failure or for non-GitHub links.
 */
export async function repoFacts(url, { fetchImpl = fetch, timeoutMs = 3000, now = Date.now() } = {}) {
  const repo = githubRepo(url);
  if (!repo) return null;
  try {
    const res = await fetchImpl(`https://api.github.com/repos/${repo}`, {
      headers: { accept: "application/vnd.github+json", "user-agent": "reelbot" },
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) return null;
    const r = await res.json();
    const stars = r.stargazers_count ?? 0;
    const starText = stars >= 1000 ? `${(stars / 1000).toFixed(stars >= 10000 ? 0 : 1).replace(/\.0$/, "")}k` : String(stars);
    const days = Math.floor((now - Date.parse(r.pushed_at)) / 86400000);
    const ago = !Number.isFinite(days) ? null : days < 1 ? "today" : days < 60 ? `${days}d ago` : days < 730 ? `${Math.round(days / 30)}mo ago` : `${Math.round(days / 365)}y ago`;
    return [`⭐ ${starText}`, ago && `updated ${ago}`, r.archived && "archived"].filter(Boolean).join(" · ");
  } catch {
    return null;
  }
}
