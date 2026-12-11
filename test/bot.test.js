import { test } from "node:test";
import assert from "node:assert/strict";
import { handleMessage, formatReply, HELP_TEXT, NO_CAPTION_TEXT } from "../lib/bot.js";
import { parseAnswer } from "../lib/resolve.js";
import { fitBytes } from "../lib/instagram.js";
import { inspectPayload } from "../lib/webhook.js";

const MAIN = "1000000000000001";

function fakeDeps(over = {}) {
  const calls = { sent: [], rows: [], reelKeys: [], updates: [] };
  const deps = {
    isOwner: (id) => id === MAIN,
    ownerId: MAIN,
    resourceHandle: "my_resource_account",
    send: async (to, text) => calls.sent.push({ to, text }),
    resolve: async () => ({
      resource_name: "Order Block Terminal",
      resource_links: ["https://github.com/rohitprasad-code/tredye-noti"],
      summary: "Free open-source order-flow scanner for NSE F&O.",
      type: "github",
      status: "found",
      keyword: "BLOCK",
      model: "fake",
      searched: true,
    }),
    creatorOf: async () => "somecreator",
    lookup: async () => null,
    findLinks: async () => [],
    pendingGated: async () => null,
    usernameOf: async () => null,
    append: async (row) => calls.rows.push(row),
    addReelKey: async (n, key) => calls.reelKeys.push({ n, key }),
    updateRow: async (n, fields) => calls.updates.push({ n, fields }),
    ...over,
  };
  return { deps, calls };
}

const reelMsg = {
  from: MAIN,
  kind: "ig_reel",
  caption: "Comment BLOCK and I'll send you the link",
  reelId: "123",
  permalink: "https://www.instagram.com/reel/abc/",
};

test("a reel gets a reply with name, summary and link, then one Sheet row", async () => {
  const { deps, calls } = fakeDeps();
  const out = await handleMessage(reelMsg, deps);
  assert.equal(out.action, "answered");
  assert.equal(calls.sent.length, 1);
  assert.match(calls.sent[0].text, /📌 Order Block Terminal/);
  assert.match(calls.sent[0].text, /github\.com\/rohitprasad-code/);
  assert.equal(calls.rows.length, 1);
  assert.equal(calls.rows[0].creator, "somecreator");
  assert.equal(calls.rows[0].reel_key, "123");
  assert.equal(calls.rows[0].status, "found");
});

test("a reel shared again gets the saved answer, no new search or row", async () => {
  let resolved = false;
  const { deps, calls } = fakeDeps({
    lookup: async () => ({ date: "2026-12-10", resource_name: "X", resource_link: "https://a.example\nhttps://b.example", summary: "s", status: "found" }),
    resolve: async () => { resolved = true; },
  });
  const out = await handleMessage(reelMsg, deps);
  assert.equal(out.action, "repeat");
  assert.equal(resolved, false);
  assert.equal(calls.rows.length, 0);
  assert.match(calls.sent[0].text, /shared this one before/);
  assert.match(calls.sent[0].text, /b\.example/);
});

test("plain text gets the help reply", async () => {
  const { deps, calls } = fakeDeps();
  const out = await handleMessage({ from: MAIN, kind: "text", text: "hi" }, deps);
  assert.equal(out.action, "help");
  assert.equal(calls.sent[0].text, HELP_TEXT);
});

test("strangers are ignored", async () => {
  const { deps, calls } = fakeDeps({ usernameOf: async () => "randomperson" });
  const out = await handleMessage({ ...reelMsg, from: "999" }, deps);
  assert.equal(out.action, "ignored");
  assert.equal(calls.sent.length, 0);
});

test("a reel whose resource is already in the Sheet adds no row and says so", async () => {
  const { deps, calls } = fakeDeps({
    findLinks: async (keys) => [{ linkKey: keys[0], rowNumber: 7, row: { resource_name: "Order Block Terminal", date: "2026-12-09", creator: "bhupesh.thukral" } }],
  });
  const out = await handleMessage(reelMsg, deps);
  assert.equal(out.action, "duplicate");
  assert.equal(calls.rows.length, 0);
  assert.match(calls.sent[0].text, /Already in your Sheet: Order Block Terminal/);
  assert.deepEqual(calls.reelKeys, [{ n: 7, key: "123" }]);
});

test("only new links go into a new row when some are already known", async () => {
  const { deps, calls } = fakeDeps({
    resolve: async () => ({ resource_name: "Two repos", resource_links: ["https://github.com/a/old", "https://github.com/b/new"], summary: "s", status: "found", model: "m" }),
    findLinks: async () => [{ linkKey: "github.com/a/old", rowNumber: 3, row: { resource_name: "Old repo", date: "2026-12-01" } }],
  });
  await handleMessage(reelMsg, deps);
  assert.equal(calls.rows[0].resource_link, "https://github.com/b/new");
  assert.match(calls.sent[0].text, /already in your Sheet: Old repo/);
});

test("a creator's DM for a waiting DM-only reel is forwarded and saved", async () => {
  const { deps, calls } = fakeDeps({
    usernameOf: async () => "ethereallunica",
    pendingGated: async (c) => (c === "ethereallunica" ? { rowNumber: 5, row: { resource_name: "Pebble Planner" } } : null),
  });
  const out = await handleMessage({ from: "creator-igsid", kind: "template", text: "Here you go!", urls: ["https://pebbleplanner.com/waitlist"] }, deps);
  assert.equal(out.action, "forwarded");
  assert.equal(calls.sent[0].to, MAIN);
  assert.match(calls.sent[0].text, /@ethereallunica replied about "Pebble Planner"/);
  assert.match(calls.sent[0].text, /pebbleplanner\.com/);
  assert.equal(calls.updates[0].n, 5);
  assert.equal(calls.updates[0].fields.status, "found (via creator DM)");
});

test("a creator DM without a link is still forwarded, so you can act on it", async () => {
  const { deps, calls } = fakeDeps({
    usernameOf: async () => "ethereallunica",
    pendingGated: async () => ({ rowNumber: 5, row: { resource_name: "Pebble Planner" } }),
  });
  await handleMessage({ from: "creator-igsid", kind: "text", text: "Follow me first and I'll send it!", urls: [] }, deps);
  assert.match(calls.sent[0].text, /Follow me first/);
  assert.match(calls.sent[0].text, /No link yet/);
  assert.equal(calls.updates.length, 0);
});

test("a failed lookup still replies and still logs", async () => {
  const { deps, calls } = fakeDeps({ resolve: async () => ({ status: "error", error: "503", model: "m" }) });
  await handleMessage(reelMsg, deps);
  assert.match(calls.sent[0].text, /couldn't look this one up/);
  assert.equal(calls.rows[0].status, "error");
});

test("the reply is still logged when sending fails", async () => {
  const { deps, calls } = fakeDeps({ send: async () => { throw new Error("token expired"); } });
  await assert.rejects(handleMessage(reelMsg, deps), /token expired/);
  assert.equal(calls.rows.length, 1);
  assert.match(calls.rows[0].status, /reply failed/);
});

test("a gated reel gives the reel link and the keyword alone on the last line", () => {
  const text = formatReply(
    { resource_name: "Pebble Planner (likely)", status: "gated", keyword: "PLAN", summary: "Waitlist only.", resource_links: [] },
    { resourceHandle: "my_resource_account", permalink: "https://www.instagram.com/reel/abc/" },
  );
  assert.match(text, /^🔒 Pebble Planner\n/);
  assert.match(text, /on the reel as @my_resource_account/);
  assert.match(text, /🎬 https:\/\/www\.instagram\.com\/reel\/abc\//);
  assert.equal(text.split("\n").at(-1), "PLAN");
});

test("many links stay under Instagram's 1,000-byte limit", () => {
  const links = Array.from({ length: 30 }, (_, i) => `https://github.com/some-long-owner-name/repository-number-${i}`);
  const text = formatReply({ resource_name: "30 repos", summary: "A list.", status: "found", resource_links: links });
  assert.ok(new TextEncoder().encode(text).length <= 1000);
  assert.match(text, /more in your Sheet/);
});

test("parseAnswer reads JSON in a code block and drops non-links", () => {
  const a = parseAnswer('```json\n{"resource_name":"A","resource_links":["https://x.dev","not a url"],"status":"found"}\n```');
  assert.deepEqual(a.resource_links, ["https://x.dev"]);
  const b = parseAnswer('{"resource_links":["https://github.com/search?q=x","https://github.com/a/b"],"status":"found"}');
  assert.deepEqual(b.resource_links, ["https://github.com/a/b"]);
  const c = parseAnswer('{"resource_links":["https://www.instagram.com/ethereallunica/","https://pebble.app"],"status":"gated"}');
  assert.deepEqual(c.resource_links, ["https://pebble.app"]);
  assert.equal(parseAnswer("no json here"), null);
});

test("fitBytes never splits an emoji", () => {
  const out = fitBytes("🔗".repeat(400), 1000);
  assert.ok(new TextEncoder().encode(out).length <= 1000);
  assert.ok(!out.includes("�"));
});

test("a shared reel's permalink and id are picked up from the real payload shape", () => {
  const [r] = inspectPayload({
    entry: [{ messaging: [{ sender: { id: MAIN }, message: { mid: "m1", attachments: [{ type: "ig_reel", payload: { reel_video_id: "777", title: "cap", url: "https://www.instagram.com/reel/XYZ/" } }] } }] }],
  });
  assert.equal(r.reelId, "777");
  assert.equal(r.permalink, "https://www.instagram.com/reel/XYZ/");
});

// ---------- audit fixes ----------

test("a reel saved after a failed lookup is looked up again on re-share", async () => {
  const { deps, calls } = fakeDeps({ lookup: async () => ({ date: "2026-12-10", status: "error", resource_name: "" }) });
  const out = await handleMessage(reelMsg, deps);
  assert.equal(out.action, "answered");
  assert.match(calls.sent[0].text, /📌 Order Block Terminal/);
  assert.equal(calls.rows.length, 1); // the Sheet replaces the errored row
});

test("two DM-only reels from one creator aren't merged by the creator's page", async () => {
  const { deps, calls } = fakeDeps({
    resolve: async () => ({ resource_name: "Calendar app", resource_links: ["https://linktr.ee/creator"], summary: "s", status: "gated", keyword: "CALENDAR" }),
    findLinks: async () => [{ linkKey: "linktr.ee/creator", rowNumber: 2, row: { resource_name: "Pebble Planner", date: "2026-12-09" } }],
  });
  const out = await handleMessage(reelMsg, deps);
  assert.equal(out.action, "answered");
  assert.equal(calls.sent[0].text.split("\n").at(-1), "CALENDAR");
  assert.equal(calls.rows[0].link_keys, "");
});

test("a long DM-only reply never loses the reel link or the keyword", () => {
  const text = formatReply(
    { resource_name: "X", status: "gated", keyword: "PLAN", summary: "word ".repeat(300), resource_links: ["https://a.example/" + "p".repeat(200)] },
    { resourceHandle: "my_resource_account", permalink: "https://www.instagram.com/reel/abc/" },
  );
  assert.ok(new TextEncoder().encode(text).length <= 1000);
  assert.match(text, /🎬 https:\/\/www\.instagram\.com\/reel\/abc\//);
  assert.equal(text.split("\n").at(-1), "PLAN");
});

test("a re-shared DM-only reel whose first reply failed still shows the keyword", async () => {
  const { deps, calls } = fakeDeps({
    lookup: async () => ({ date: "2026-12-10", status: "gated (reply failed)", resource_name: "Pebble", keyword: "PLAN", reel_link: "https://www.instagram.com/reel/abc/" }),
  });
  await handleMessage(reelMsg, deps);
  assert.match(calls.sent[0].text, /🔒 Pebble/);
  assert.equal(calls.sent[0].text.split("\n").at(-1), "PLAN");
});

test("Instagram links in a creator's DM aren't saved as the resource", async () => {
  const { deps, calls } = fakeDeps({
    usernameOf: async () => "creator",
    pendingGated: async () => ({ rowNumber: 5, row: { resource_name: "Pebble" } }),
  });
  await handleMessage({ from: "999", kind: "text", text: "follow me first", urls: ["https://www.instagram.com/creator/"] }, deps);
  assert.equal(calls.updates.length, 0);
  assert.match(calls.sent[0].text, /No link yet/);
});

test("a creator's link that couldn't be forwarded is marked in the Sheet", async () => {
  const { deps, calls } = fakeDeps({
    usernameOf: async () => "creator",
    pendingGated: async () => ({ rowNumber: 5, row: { resource_name: "Pebble" } }),
    send: async () => { throw new Error("outside 24h window"); },
  });
  await handleMessage({ from: "999", kind: "text", text: "here", urls: ["https://pebble.app"] }, deps);
  assert.equal(calls.updates[0].fields.status, "found (via creator DM, not forwarded)");
});

// ---------- reels sent from the resource account to itself ----------

const SELF = "1000000000000002";
const selfDeps = (over) => fakeDeps({ selfId: SELF, isOwner: (id) => id === MAIN || id === SELF, ...over });

test("a reel sent from the resource account to itself is answered in that chat", async () => {
  const { deps, calls } = selfDeps();
  const out = await handleMessage({ ...reelMsg, from: SELF, selfShare: true }, deps);
  assert.equal(out.action, "answered");
  assert.equal(calls.sent[0].to, SELF);
  assert.equal(calls.rows.length, 1);
});

test("a reel shared by hand to someone else is ignored", async () => {
  const { deps, calls } = selfDeps();
  const out = await handleMessage({ ...reelMsg, from: "555", selfShare: true }, deps);
  assert.equal(out.action, "ignored");
  assert.equal(calls.sent.length + calls.rows.length, 0);
});

test("the bot never answers its own messages (no reply loop)", async () => {
  const { deps, calls } = selfDeps();
  const out = await handleMessage({ from: SELF, kind: "text", text: "📌 a bot reply" }, deps);
  assert.equal(out.action, "ignored");
  assert.equal(calls.sent.length, 0);
});

// ---------- creator DMs with no reel waiting (a comment made by hand) ----------

const CREATOR = "3000000000000003";
const kitTemplate = {
  title: "Here's the starter kit: my 90-day plan and seven resources. Free with my newsletter.",
  links: [{ title: "Get the kit", url: "https://my.manychat.com/r?act=abc" }],
  buttons: [],
};

test("a creator's button message with links is saved and forwarded even with no reel waiting", async () => {
  const { deps, calls } = fakeDeps({
    selfId: SELF,
    usernameOf: async () => "kitcreator",
    latestTemplateFrom: async () => kitTemplate,
    unwrapLink: async () => "https://kit.example.com/subscribe",
    append: async (row) => { calls.rows.push(row); return { ok: true, rowNumber: 9 }; },
  });
  const out = await handleMessage({ from: CREATOR, kind: "template", urls: [] }, deps);
  assert.equal(out.action, "forwarded");
  assert.equal(out.saved, "new");
  assert.equal(out.rowNumber, 9);
  assert.equal(calls.sent[0].to, SELF);
  assert.match(calls.sent[0].text, /🔗 https:\/\/kit\.example\.com\/subscribe/);
  assert.match(calls.sent[0].text, /Saved to your Sheet/);
  assert.equal(calls.rows[0].creator, "kitcreator");
  assert.equal(calls.rows[0].resource_name, "Starter kit");
  assert.equal(calls.rows[0].resource_link, "https://kit.example.com/subscribe");
  assert.equal(calls.rows[0].status, "found (via creator DM)");
  assert.equal(calls.rows[0].link_keys, "kit.example.com/subscribe");
});

test("a resource already in the Sheet isn't added twice from a creator DM", async () => {
  const { deps, calls } = fakeDeps({
    selfId: SELF,
    usernameOf: async () => "kitcreator",
    latestTemplateFrom: async () => kitTemplate,
    unwrapLink: async () => "https://kit.example.com/subscribe",
    findLinks: async () => [{ linkKey: "kit.example.com/subscribe", rowNumber: 4, row: { resource_name: "Kit" } }],
  });
  const out = await handleMessage({ from: CREATOR, kind: "template", urls: [] }, deps);
  assert.equal(out.saved, "already");
  assert.equal(calls.rows.length, 0);
  assert.match(calls.sent[0].text, /Already in your Sheet/);
});

test("plain text with a link from someone with no reel waiting is ignored", async () => {
  const { deps, calls } = fakeDeps({
    selfId: SELF,
    usernameOf: async () => "stranger",
    latestTemplateFrom: async () => { throw new Error("should not be read for text"); },
  });
  const out = await handleMessage({ from: CREATOR, kind: "text", text: "earn $$$ https://spam.example", urls: ["https://spam.example"] }, deps);
  assert.equal(out.action, "ignored");
  assert.equal(calls.sent.length, 0);
  assert.equal(calls.rows.length, 0);
});

test("a tap-to-reply button is answered for you, and you're told; nothing is saved yet", async () => {
  const { deps, calls } = fakeDeps({
    selfId: SELF,
    usernameOf: async () => "tapcreator",
    latestTemplateFrom: async () => ({ title: "Thanks for watching! Tap below and I'll send it.", links: [], buttons: ["Send me the link"] }),
  });
  const out = await handleMessage({ from: CREATOR, kind: "template", urls: [] }, deps);
  assert.equal(out.action, "forwarded");
  assert.equal(out.saved, "nothing");
  assert.equal(out.answered, "Send me the link");
  assert.deepEqual(calls.sent[0], { to: CREATOR, text: "Send me the link" });
  assert.match(calls.sent[1].text, /I answered "Send me the link" for you/);
  assert.match(calls.sent[1].text, /https:\/\/ig\.me\/m\/tapcreator/);
  assert.equal(calls.rows.length, 0);
});

test("the bot answers one creator at most twice an hour (two bots can't loop)", async () => {
  const { deps, calls } = fakeDeps({
    selfId: SELF,
    usernameOf: async () => "loopcreator",
    latestTemplateFrom: async () => ({ title: "Tap below", links: [], buttons: ["Get it"] }),
  });
  for (let i = 0; i < 3; i++) await handleMessage({ from: CREATOR, kind: "template", urls: [] }, deps);
  assert.equal(calls.sent.filter((m) => m.to === CREATOR).length, 2);
  assert.match(calls.sent.at(-1).text, /tap "Get it" in their chat/);
});

test("if answering the creator fails, you get the one-tap link instead", async () => {
  const { deps, calls } = fakeDeps({
    selfId: SELF,
    usernameOf: async () => "failcreator",
    latestTemplateFrom: async () => ({ title: "Tap below", links: [], buttons: ["Get it"] }),
    send: async (to, text) => { if (to === CREATOR) throw new Error("not allowed"); calls.sent.push({ to, text }); },
  });
  const out = await handleMessage({ from: CREATOR, kind: "template", urls: [] }, deps);
  assert.equal(out.answered, null);
  assert.match(calls.sent[0].text, /tap "Get it" in their chat/);
});

test("'follow me first' is never answered for you: you're told to follow", async () => {
  const { deps, calls } = fakeDeps({
    selfId: SELF,
    usernameOf: async () => "followcreator",
    latestTemplateFrom: async () => ({ title: "Follow me first, then tap below!", links: [], buttons: ["I followed"] }),
  });
  await handleMessage({ from: CREATOR, kind: "template", urls: [] }, deps);
  assert.equal(calls.sent.filter((m) => m.to === CREATOR).length, 0);
  assert.match(calls.sent[0].text, /Follow @followcreator, then tap "I followed"/);
});

test("if the resource account's own chat can't be reached, the forward goes to the main account", async () => {
  const { deps, calls } = fakeDeps({
    selfId: SELF,
    usernameOf: async () => "kitcreator",
    latestTemplateFrom: async () => kitTemplate,
    unwrapLink: async (u) => u.replace("my.manychat.com/r?act=abc", "kit.example.com/"),
    send: async (to, text) => { if (to === SELF) throw new Error("outside window"); calls.sent.push({ to, text }); },
  });
  const out = await handleMessage({ from: CREATOR, kind: "template", urls: [] }, deps);
  assert.equal(out.to, MAIN);
  assert.equal(out.sendError, null);
  assert.equal(calls.sent[0].to, MAIN);
});

test("a message Meta delivers twice is answered once", async () => {
  const seen = new Set();
  const { deps, calls } = fakeDeps({ firstSeen: (mid) => (seen.has(mid) ? false : (seen.add(mid), true)) });
  const msg = { ...reelMsg, mid: "m-dup" };
  await handleMessage(msg, deps);
  const again = await handleMessage(msg, deps);
  assert.equal(again.action, "ignored");
  assert.equal(calls.sent.length, 1);
});

test("a reel with no caption is told so, not given the help text", async () => {
  const { deps, calls } = fakeDeps();
  const r = await handleMessage({ ...reelMsg, caption: null }, deps);
  assert.equal(r.action, "no caption");
  assert.equal(calls.sent[0].text, NO_CAPTION_TEXT);
  assert.equal(calls.rows.length, 0);
});

import { realDeps } from "../lib/deps.js";

test("failures are written to the Events tab, ordinary lines are not", async () => {
  const posted = [];
  const fetchStub = globalThis.fetch;
  globalThis.fetch = async (url, init) => { posted.push(JSON.parse(init.body)); return { status: 200, text: async () => '{"ok":true}' }; };
  try {
    const lines = [];
    const d = realDeps({ SHEET_URL: "https://sheet", SHEET_SECRET: "s" }, (l) => lines.push(l));
    d.log("resolved 1: found (m, search on)");
    d.log("send failed: API access blocked");
    await d.flush();
    assert.equal(lines.length, 2);
    assert.equal(posted.length, 1);
    assert.equal(posted[0].action, "event");
    assert.equal(posted[0].event.level, "ALERT");
  } finally {
    globalThis.fetch = fetchStub;
  }
});

import { formatReply as fmt, verdictLine } from "../lib/bot.js";


test("the worth-it verdict is parsed, shown in the reply and only when given", () => {
  const a = parseAnswer('{"resource_name":"X","resource_links":["https://github.com/a/x"],"summary":"s","status":"found","worth_it":"Maybe","verdict":"early, 300 stars"}');
  assert.equal(a.worth_it, "maybe");
  assert.equal(verdictLine(a), "🤔 Maybe: early, 300 stars");
  assert.match(fmt(a), /📌 X\ns\n🤔 Maybe: early, 300 stars\n🔗 https:\/\/github.com\/a\/x/);
  const b = parseAnswer('{"resource_name":"X","resource_links":[],"summary":"s","status":"gated","worth_it":"whatever"}');
  assert.equal(verdictLine(b), "");
  assert.doesNotMatch(fmt(b), /Maybe|Worth|skip/);
});

test("a creator's links fill the latest DM-only reel saved without a creator name", async () => {
  const today = new Date(Date.now() + 5.5 * 3600000).toISOString().slice(0, 10);
  const blankRow = (date) => async (c) => (c === "" ? { rowNumber: 9, row: { resource_name: "AI repo", creator: "", date } } : null);

  let { deps, calls } = fakeDeps({ usernameOf: async () => "okaashish", pendingGated: blankRow(today) });
  await handleMessage({ from: "creator-igsid", kind: "template", text: "Here it is", urls: ["https://github.com/a/teach"] }, deps);
  assert.equal(calls.updates[0].n, 9);
  assert.equal(calls.updates[0].fields.creator, "okaashish");
  assert.match(calls.sent[0].text, /replied about "AI repo"/);

  // An old blank row is not matched: the links get a row of their own.
  ({ deps, calls } = fakeDeps({
    usernameOf: async () => "okaashish", pendingGated: blankRow("2026-01-01"),
    latestTemplateFrom: async () => ({ title: "Here it is", links: [{ title: "Open", url: "https://github.com/a/teach" }], buttons: [] }),
  }));
  await handleMessage({ from: "creator-igsid", kind: "template", text: "", urls: [] }, deps);
  assert.equal(calls.updates.length, 0);
  assert.equal(calls.rows.length, 1);

  // Plain text from a stranger never takes this path.
  ({ deps, calls } = fakeDeps({ usernameOf: async () => "stranger", pendingGated: blankRow(today) }));
  const out = await handleMessage({ from: "creator-igsid", kind: "text", text: "hi", urls: [] }, deps);
  assert.equal(out.action, "ignored");
});

test("caption not enough: the video is watched and the lookup runs again with what it named", async () => {
  const asked = [];
  const { deps, calls } = fakeDeps({
    creatorOf: async () => null,
    resolve: async (reel) => {
      asked.push(reel);
      return reel.caption.includes("JobPilot")
        ? { resource_name: "JobPilot", resource_links: ["https://jobpilot.app"], summary: "s", status: "found", model: "m" }
        : { resource_name: "Job tool", resource_links: [], summary: "s", status: "gated", keyword: "OFFER", model: "m" };
    },
    watchReel: async () => ({ creator: "cyborggirll", caption: "Automate your job hunt", names: "JobPilot\njobpilot.app" }),
  });
  await handleMessage(reelMsg, deps);
  assert.equal(asked.length, 2);
  assert.match(asked[1].caption, /Named in the video[\s\S]*JobPilot/);
  assert.equal(asked[1].creator, "cyborggirll");
  assert.match(calls.sent[0].text, /Checking the video/);
  assert.match(calls.sent[1].text, /📌 JobPilot/);
  assert.equal(calls.rows[0].creator, "cyborggirll");
  assert.equal(calls.rows[0].status, "found");
});

test("the video is not watched when the caption already found it, or when it names nothing", async () => {
  let watched = 0;
  let { deps } = fakeDeps({ watchReel: async () => { watched++; return { names: "X" }; } });
  await handleMessage(reelMsg, deps);
  assert.equal(watched, 0);

  let resolves = 0;
  ({ deps } = fakeDeps({
    resolve: async () => { resolves++; return { resource_name: "?", resource_links: [], status: "gated", keyword: "K", model: "m" }; },
    watchReel: async () => ({ names: "" }),
  }));
  await handleMessage(reelMsg, deps);
  assert.equal(resolves, 1);
});

test("GitHub facts join the verdict line in the reply", async () => {
  const { deps, calls } = fakeDeps({
    resolve: async () => ({ resource_name: "Repo", resource_links: ["https://github.com/a/b"], summary: "A tool.", status: "found", worth_it: "yes", verdict: "solid and free", model: "m" }),
    repoFacts: async () => "⭐ 12k · updated 3d ago",
  });
  await handleMessage(reelMsg, deps);
  assert.match(calls.sent[0].text, /👍 Worth it: solid and free · ⭐ 12k · updated 3d ago/);
});

test("a found answer that is only a topic guess still gets the video check, and the named one wins", async () => {
  const { deps, calls } = fakeDeps({
    resolve: async (reel) => reel.caption.includes("LearnHarness")
      ? { resource_name: "LearnHarness", resource_links: ["https://github.com/x/learnharness"], summary: "s", status: "found", named: true, model: "m" }
      : { resource_name: "Popular AI repo", resource_links: ["https://github.com/big/repo"], summary: "s", status: "found", named: false, model: "m" },
    watchReel: async () => ({ creator: "okaashish", names: "LearnHarness" }),
  });
  await handleMessage(reelMsg, deps);
  assert.match(calls.sent.at(-1).text, /📌 LearnHarness/);
});

import { shortName } from "../lib/bot.js";

test("a long list of names becomes a short title; a normal name is kept", () => {
  assert.equal(shortName("Agent-Reach, humanizer, youtube-skills, mattpocock skills, minions", 17), "17 tools: Agent-Reach, humanizer, youtube-skills…");
  assert.equal(shortName("Kimi Agent Swarm (likely)"), "Kimi Agent Swarm");
  assert.equal(shortName("Google AX, Hindsight, Paperclip"), "Google AX, Hindsight, Paperclip");
});

test("no GitHub numbers on a list reel (they'd be the first repo's only)", async () => {
  let asked = 0;
  const { deps, calls } = fakeDeps({
    resolve: async () => ({ resource_name: "A, B, C", resource_links: ["https://github.com/a/a", "https://github.com/b/b", "https://github.com/c/c"], summary: "s", status: "found", worth_it: "yes", verdict: "good", model: "m" }),
    repoFacts: async () => { asked++; return "⭐ 1k"; },
  });
  await handleMessage(reelMsg, deps);
  assert.equal(asked, 0);
  assert.doesNotMatch(calls.sent[0].text, /⭐/);
});

test("a DM-only prompt gets our own version from the video as a second message", async () => {
  let made = 0;
  const { deps, calls } = fakeDeps({
    resolve: async () => ({ resource_name: "LinkedIn Profile Prompt", resource_links: [], summary: "s", status: "gated", type: "prompt", keyword: "PROFILE", model: "m" }),
    watchReel: async () => ({ names: "", notes: "Export LinkedIn data, paste Connections.csv into Claude with a prompt that scores credibility." }),
    recreate: async () => { made++; return "You are a LinkedIn coach. Using [Connections.csv]…"; },
  });
  await handleMessage(reelMsg, deps);
  assert.equal(made, 1);
  assert.match(calls.sent.at(-2).text, /PROFILE$/);
  assert.match(calls.sent.at(-1).text, /✍️ Don't want to wait\?[\s\S]*LinkedIn coach/);
});

test("no own version for a DM-only app or course (only prompts and templates)", async () => {
  let made = 0;
  const { deps } = fakeDeps({
    resolve: async () => ({ resource_name: "Secret app", resource_links: [], summary: "s", status: "gated", type: "app", keyword: "APP", model: "m" }),
    watchReel: async () => ({ names: "", notes: "Shows an app." }),
    recreate: async () => { made++; return "x"; },
  });
  await handleMessage(reelMsg, deps);
  assert.equal(made, 0);
});


import { nextStep } from "../lib/bot.js";

test("nextStep: a button, a quoted word or a word in capitals; not a plain word", () => {
  assert.equal(nextStep("Tap below", ["Send it"]), "Send it");
  assert.equal(nextStep("Reply YES to get the link"), "YES");
  assert.equal(nextStep('Type "guide" and it\'s yours'), "guide");
  assert.equal(nextStep("Reply with LINK"), "LINK");
  assert.equal(nextStep("I'll reply back soon"), null);
  assert.equal(nextStep("Thanks for watching!"), null);
});

const gatedResult = { resource_name: "Secret Guide", resource_links: [], summary: "s", status: "gated", type: "guide", keyword: "GUIDE", model: "m" };

test("a DM-only reel whose keyword was unlocked before gets that link, with no comment step", async () => {
  let resolves = 0;
  const { deps, calls } = fakeDeps({
    resolve: async () => { resolves++; return gatedResult; },
    unlocked: async (creator, kw) => (creator === "somecreator" && kw === "GUIDE"
      ? { rowNumber: 7, row: { date: "2026-12-09", resource_name: "Secret Guide", resource_link: "https://guide.example.com", summary: "The guide.", status: "found (via creator DM)" } }
      : null),
    watchReel: async () => { throw new Error("should not watch"); },
  });
  const out = await handleMessage(reelMsg, deps);
  assert.equal(out.action, "unlocked");
  assert.equal(resolves, 1);
  assert.match(calls.sent[0].text, /🔓 Unlocked before \(2026-12-09\)/);
  assert.match(calls.sent[0].text, /guide\.example\.com/);
  assert.doesNotMatch(calls.sent[0].text, /Comment the word/);
  assert.deepEqual(calls.reelKeys, [{ n: 7, key: "123" }]);
  assert.equal(calls.rows.length, 0);
});

test("the unlocked check runs again once the video tells who the creator is", async () => {
  const asked = [];
  const { deps, calls } = fakeDeps({
    creatorOf: async () => null,
    resolve: async () => gatedResult,
    watchReel: async () => ({ creator: "vidcreator", names: "", comments: "" }),
    unlocked: async (creator) => { asked.push(creator); return creator === "vidcreator" ? { rowNumber: 3, row: { date: "2026-12-10", resource_name: "G", resource_link: "https://g.example.com", status: "found" } } : null; },
  });
  const out = await handleMessage(reelMsg, deps);
  assert.deepEqual(asked, ["vidcreator"]);
  assert.equal(out.action, "unlocked");
  assert.match(calls.sent.at(-1).text, /g\.example\.com/);
});

test("a still DM-only reel is looked up again with the creator's bio page", async () => {
  const captions = [];
  const { deps, calls } = fakeDeps({
    resolve: async ({ caption }) => {
      captions.push(caption);
      return /link-in-bio/.test(caption)
        ? { ...gatedResult, status: "found", resource_links: ["https://stan.store/c/guide"], worth_it: "yes", verdict: "ok" }
        : gatedResult;
    },
    creatorPage: async () => "Bio: free stuff\n- Secret Guide (free): https://stan.store/c/guide",
  });
  const out = await handleMessage(reelMsg, deps);
  assert.equal(out.status, "found");
  assert.equal(captions.length, 2);
  assert.match(captions[1], /Secret Guide \(free\): https:\/\/stan\.store/);
  assert.match(calls.sent[0].text, /stan\.store\/c\/guide/);
});

test("no bio check when the reel was already found", async () => {
  let asked = 0;
  const { deps } = fakeDeps({ creatorPage: async () => { asked++; return "x"; } });
  await handleMessage(reelMsg, deps);
  assert.equal(asked, 0);
});
