// Google Apps Script for the "Reel Resources" Sheet.
// Paste into the Sheet's Extensions → Apps Script, set SECRET (Project Settings →
// Script properties → SECRET), then Deploy → New deployment → Web app,
// Execute as: Me, Who has access: Anyone. The bot sends the secret with every call.
// One row per distinct resource. "Reel keys" and "Link keys" (hidden) let the bot
// spot a reel or a resource it has seen before.

const COLUMNS = [
  "date", "reel_link", "creator", "resource_name", "resource_link",
  "summary", "type", "status", "keyword", "reel_key", "link_keys",
];
const HEADERS = [
  "Date", "Reel link", "Creator", "Resource name", "Resource link",
  "Summary", "Type", "Status", "Keyword", "Reel keys", "Link keys",
];
const col = (name) => COLUMNS.indexOf(name);

function doPost(e) {
  const lock = LockService.getScriptLock();
  lock.waitLock(20000); // two reels at once must not both add the same resource
  try {
    const body = JSON.parse(e.postData.contents);
    const secret = PropertiesService.getScriptProperties().getProperty("SECRET");
    if (!secret || body.secret !== secret) return json({ ok: false, error: "bad secret" });

    if (body.action === "event") {
      logEvent(body.event || {});
      return json({ ok: true });
    }

    const sheet = getSheet();
    const rows = readRows(sheet);

    switch (body.action) {
      case "lookup": {
        const hit = rows.find((r) => lines(r.row.reel_key).includes(String(body.reelKey)));
        return json({ ok: true, row: hit ? hit.row : null });
      }
      case "findLinks": {
        const wanted = new Set(body.linkKeys || []);
        const matches = [];
        rows.forEach((r) => lines(r.row.link_keys).forEach((k) => {
          if (wanted.has(k)) matches.push({ linkKey: k, rowNumber: r.rowNumber, row: r.row });
        }));
        return json({ ok: true, matches });
      }
      case "pendingGated": {
        const who = String(body.creator || "").toLowerCase();
        const hit = rows.slice().reverse().find((r) =>
          String(r.row.creator).toLowerCase() === who && String(r.row.status).startsWith("gated"));
        return json({ ok: true, match: hit || null });
      }
      case "unlocked": {
        // The same creator and keyword on another reel: the link someone already got.
        const who = String(body.creator || "").toLowerCase();
        const kw = String(body.keyword || "").trim().toLowerCase();
        const hit = who && kw ? rows.slice().reverse().find((r) =>
          String(r.row.creator).toLowerCase() === who &&
          String(r.row.keyword).trim().toLowerCase() === kw &&
          String(r.row.status).startsWith("found") &&
          String(r.row.resource_link).trim() !== "") : null;
        return json({ ok: true, match: hit || null });
      }
      case "append": {
        // Re-checked here, under the lock: two reels handled at once (or a retried
        // webhook) must not both add the same reel or resource.
        const reelKey = String(body.row.reel_key || "");
        const linkKeys = lines(body.row.link_keys);
        const same = rows.find((r) => reelKey && lines(r.row.reel_key).includes(reelKey));
        if (same && String(same.row.status).startsWith("error")) {
          // An earlier lookup failed: replace that row with the new answer.
          sheet.getRange(same.rowNumber, 1, 1, COLUMNS.length).setValues([COLUMNS.map((k) => plain(body.row[k] ?? ""))]);
          return json({ ok: true, rowNumber: same.rowNumber, replaced: true });
        }
        if (same) return json({ ok: true, rowNumber: same.rowNumber, existing: true });
        const dup = linkKeys.length && rows.find((r) => lines(r.row.link_keys).some((k) => linkKeys.includes(k)));
        if (dup) {
          const cell = sheet.getRange(dup.rowNumber, col("reel_key") + 1);
          cell.setValue(lines(cell.getValue()).concat(reelKey).join("\n"));
          return json({ ok: true, rowNumber: dup.rowNumber, existing: true });
        }
        sheet.appendRow(COLUMNS.map((k) => plain(body.row[k] ?? "")));
        return json({ ok: true, rowNumber: sheet.getLastRow() });
      }
      case "addReelKey": {
        const cell = sheet.getRange(body.rowNumber, col("reel_key") + 1);
        const keys = lines(cell.getValue());
        if (!keys.includes(String(body.reelKey))) cell.setValue(keys.concat(String(body.reelKey)).join("\n"));
        return json({ ok: true });
      }
      case "update":
        Object.keys(body.fields || {}).forEach((k) => {
          if (col(k) >= 0) sheet.getRange(body.rowNumber, col(k) + 1).setValue(plain(body.fields[k]));
        });
        return json({ ok: true });
      default:
        return json({ ok: false, error: "unknown action" });
    }
  } catch (err) {
    return json({ ok: false, error: String(err) });
  } finally {
    lock.releaseLock();
  }
}

function getSheet() {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  let sheet = ss.getSheetByName("Reels");
  if (!sheet) {
    sheet = ss.insertSheet("Reels");
    sheet.appendRow(HEADERS);
    sheet.setFrozenRows(1);
    sheet.getRange(1, 1, 1, HEADERS.length).setFontWeight("bold");
    sheet.hideColumns(col("reel_key") + 1, 2);
  }
  return sheet;
}

function readRows(sheet) {
  const last = sheet.getLastRow();
  if (last < 2) return [];
  return sheet.getRange(2, 1, last - 1, COLUMNS.length).getValues().map((values, i) => {
    const row = {};
    COLUMNS.forEach((k, j) => (row[k] = values[j] instanceof Date ? Utilities.formatDate(values[j], "Asia/Kolkata", "yyyy-MM-dd") : values[j]));
    return { rowNumber: i + 2, row };
  });
}

const lines = (v) => String(v || "").split("\n").map((s) => s.trim()).filter(Boolean);

function json(obj) {
  return ContentService.createTextOutput(JSON.stringify(obj)).setMimeType(ContentService.MimeType.JSON);
}

// Text from Instagram or the model is stored as text, never run as a formula
// ("=IMPORTXML(...)" in a caption must not execute).
const plain = (v) => (typeof v === "string" && /^[=+\-@]/.test(v) ? "'" + v : v);

// Failures and alerts from the bot, newest at the bottom; the last 2,000 are kept.
function logEvent(ev) {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  let sh = ss.getSheetByName("Events");
  if (!sh) {
    sh = ss.insertSheet("Events");
    sh.appendRow(["Time (India)", "Level", "What", "Details"]);
    sh.setFrozenRows(1);
    sh.getRange(1, 1, 1, 4).setFontWeight("bold");
  }
  const when = Utilities.formatDate(new Date(), "Asia/Kolkata", "yyyy-MM-dd HH:mm:ss");
  sh.appendRow([when, plain(String(ev.level || "").slice(0, 10)), plain(String(ev.what || "").slice(0, 200)), plain(String(ev.detail || "").slice(0, 1000))]);
  const extra = sh.getLastRow() - 2001;
  if (extra > 0) sh.deleteRows(2, extra);
  if (ev.level === "ALERT") {
    try { emailAlert(ev); } catch (e) { console.log("alert email failed: " + e); }
  }
}

// Serious problems (Meta block, rejected token, empty Gemini credit) are also emailed to
// the Sheet's owner: at most one email per kind of problem every 6 hours.
function emailAlert(ev) {
  const what = String(ev.what || "Problem").slice(0, 200);
  const cache = CacheService.getScriptCache();
  const key = "alerted:" + Utilities.base64Encode(what).slice(0, 200);
  if (cache.get(key)) return;
  cache.put(key, "1", 6 * 60 * 60);
  const to = Session.getEffectiveUser().getEmail();
  const body = what + "\n\nDetails: " + String(ev.detail || "").slice(0, 1000) +
    "\n\nThe Events tab in the Reel Resources sheet has the full list.";
  MailApp.sendEmail(to, "Reel bot needs attention: " + what, body);
}

// Run this once from the editor (select it, then Run) to allow email alerts.
// It sends one test email to the Sheet's owner.
function testEmailAlert() {
  MailApp.sendEmail(Session.getEffectiveUser().getEmail(), "Reel bot: email alerts are on",
    "You'll get an email like this if the bot stops working (Meta block, token rejected, Gemini credit empty).");
}
