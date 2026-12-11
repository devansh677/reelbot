// Talks to the Google Apps Script web app attached to the "Reel Resources" Sheet
// (see sheet/Code.gs).

// Every action is safe to repeat (append re-checks the reel key, update and addReelKey
// overwrite), so a brief Google hiccup (an HTML error page, a timeout, a busy lock) is
// retried instead of losing the row.
async function call(body, { url, secret, fetchImpl = fetch, tries = 3, waitMs = 1000 }) {
  let lastError;
  for (let attempt = 1; attempt <= tries; attempt++) {
    try {
      const res = await fetchImpl(url, {
        method: "POST",
        headers: { "content-type": "text/plain" }, // Apps Script reads e.postData.contents
        body: JSON.stringify({ ...body, secret }),
        redirect: "follow",
        signal: AbortSignal.timeout(20000),
      });
      const text = await res.text();
      let data;
      try { data = JSON.parse(text); } catch { throw Object.assign(new Error(`Sheet answered non-JSON (${res.status}): ${text.slice(0, 120)}`), { retry: true }); }
      if (!data.ok) throw Object.assign(new Error(`Sheet error: ${data.error}`), { retry: /lock|timed? ?out|service/i.test(String(data.error)) });
      return data;
    } catch (e) {
      lastError = e;
      const retryable = e.retry || e.name === "TimeoutError" || e.name === "TypeError"; // TypeError: network failure
      if (!retryable || attempt === tries) break;
      await new Promise((r) => setTimeout(r, waitMs * attempt));
    }
  }
  throw lastError;
}

/** The saved row for this reel (by reel key), or null. */
export const lookupReel = async (reelKey, opts) => (await call({ action: "lookup", reelKey }, opts)).row ?? null;

/** Rows that already hold any of these link keys: [{linkKey, rowNumber, row}]. */
export const findLinks = async (linkKeys, opts) => (await call({ action: "findLinks", linkKeys }, opts)).matches ?? [];

/** Newest row still waiting on this creator for a DM-only resource: {rowNumber, row} or null. */
export const pendingGated = async (creator, opts) => (await call({ action: "pendingGated", creator }, opts)).match ?? null;

/**
 * Newest row from this creator with this keyword whose link is already unlocked (found by
 * search or sent by the creator), as {rowNumber, row}, or null. An older Sheet script
 * without this action counts as "none".
 */
export async function unlocked(creator, keyword, opts) {
  try {
    return (await call({ action: "unlocked", creator, keyword }, opts)).match ?? null;
  } catch (e) {
    if (/unknown action/i.test(e.message)) return null;
    throw e;
  }
}

export const appendRow = (row, opts) => call({ action: "append", row }, opts);
export const addReelKey = (rowNumber, reelKey, opts) => call({ action: "addReelKey", rowNumber, reelKey }, opts);
export const updateRow = (rowNumber, fields, opts) => call({ action: "update", rowNumber, fields }, opts);

/** Add a line to the Sheet's "Events" tab (failures, alerts). */
export const logEvent = (event, opts) => call({ action: "event", event }, { ...opts, tries: 2 });
