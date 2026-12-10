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
  for (const p of [...u.searchParams.keys()]) if (/^(utm_|fbclid|igshid|igsh|ref$|si$)/i.test(p)) u.searchParams.delete(p);
  const query = u.searchParams.toString();
  return `${host}/${parts.join("/")}${query ? `?${query}` : ""}`.toLowerCase();
}
