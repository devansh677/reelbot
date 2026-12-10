import { test } from "node:test";
import assert from "node:assert/strict";
import { linkKey, extractUrls } from "../lib/links.js";

test("the same resource written differently gives the same key", () => {
  assert.equal(linkKey("https://www.GitHub.com/Owner/Repo/"), "github.com/owner/repo");
  assert.equal(linkKey("https://github.com/owner/repo/tree/main/docs"), "github.com/owner/repo");
  assert.equal(linkKey("https://github.com/owner/repo.git"), "github.com/owner/repo");
  assert.equal(linkKey("https://tool.dev/?utm_source=ig&igsh=abc"), linkKey("http://www.tool.dev"));
  assert.notEqual(linkKey("https://site.com/a"), linkKey("https://site.com/b"));
});

test("links are found in text and nested buttons, CDN links are skipped", () => {
  const urls = extractUrls({
    text: "Here it is: https://example.com/guide. Enjoy!",
    attachments: [{ type: "template", payload: { buttons: [{ url: "https://notion.so/page" }] } },
                  { type: "image", payload: { url: "https://lookaside.fbsbx.com/x" } }],
  });
  assert.deepEqual(urls.sort(), ["https://example.com/guide", "https://notion.so/page"]);
});

import { unwrapLink, cleanLink } from "../lib/links.js";
import { latestTemplateFrom } from "../lib/instagram.js";

test("tracking redirects are followed to the real page, without tracking parameters", async () => {
  const seen = [];
  const fetchImpl = async (url) => {
    seen.push(url);
    return { status: 302, headers: { get: () => "https://kit.example.com/subscribe?utm_source=instagram&mcp_token=xyz&plan=free" } };
  };
  assert.equal(await unwrapLink("https://my.manychat.com/r?act=abc&u=1", { fetchImpl }), "https://kit.example.com/subscribe?plan=free");
  assert.equal(seen.length, 1);
  // Ordinary links are only cleaned, never fetched.
  assert.equal(await unwrapLink("https://github.com/a/b?utm_source=x", { fetchImpl }), "https://github.com/a/b");
  assert.equal(seen.length, 1);
  // A failed request keeps the link.
  assert.equal(await unwrapLink("https://bit.ly/x", { fetchImpl: async () => { throw new Error("down"); } }), "https://bit.ly/x");
  assert.equal(cleanLink("not a url"), "not a url");
});

test("a creator's newest button message is read back with its links and buttons", async () => {
  const fetchImpl = async (url) => ({
    ok: true,
    json: async () => url.includes("/conversations")
      ? { data: [{ id: "C0", participants: { data: [{ id: "999" }, { id: "7" }] } }, { id: "C1", participants: { data: [{ id: "999" }, { id: "42" }] } }] }
      : url.includes("/C1/") ? { data: [
          { from: { id: "999" }, attachments: { data: [{ generic_template: { title: "mine" } }] } },
          { from: { id: "42" }, attachments: { data: [{ generic_template: { title: "Kit", cta: [
            { title: "Get it", url: "https://my.manychat.com/r?act=1", type: "web_url" },
            { title: "Send me the link", type: "postback" },
          ] } }] } },
        ] } : { data: [] },
  });
  assert.equal(await latestTemplateFrom("5", { token: "EAAtest", igUserId: "999", fetchImpl }), null);
  const t = await latestTemplateFrom("42", { token: "EAAtest", igUserId: "999", fetchImpl });
  assert.deepEqual(t, { title: "Kit", links: [{ title: "Get it", url: "https://my.manychat.com/r?act=1" }], buttons: ["Send me the link"] });
});

import { appendRow } from "../lib/sheet.js";

test("a Sheet hiccup (HTML error page) is retried, and a real error is not", async () => {
  let n = 0;
  const flaky = async () => (++n === 1
    ? { status: 500, text: async () => "<!DOCTYPE html><html>error</html>" }
    : { status: 200, text: async () => JSON.stringify({ ok: true, rowNumber: 7 }) });
  const res = await appendRow({ reel_key: "1" }, { url: "u", secret: "s", fetchImpl: flaky, waitMs: 1 });
  assert.equal(res.rowNumber, 7);
  assert.equal(n, 2);

  let m = 0;
  const bad = async () => { m++; return { status: 200, text: async () => JSON.stringify({ ok: false, error: "bad secret" }) }; };
  await assert.rejects(appendRow({}, { url: "u", secret: "s", fetchImpl: bad, waitMs: 1 }), /bad secret/);
  assert.equal(m, 1);
});

import { linkExists } from "../lib/links.js";

test("only a clear 404/410 counts as a dead link", async () => {
  const st = (status) => async () => ({ status });
  assert.equal(await linkExists("https://x", { fetchImpl: st(404) }), false);
  assert.equal(await linkExists("https://x", { fetchImpl: st(410) }), false);
  assert.equal(await linkExists("https://x", { fetchImpl: st(200) }), true);
  assert.equal(await linkExists("https://x", { fetchImpl: st(403) }), true);
  assert.equal(await linkExists("https://x", { fetchImpl: async () => { throw new Error("down"); } }), true);
});

import { classify } from "../lib/events.js";

test("failures and alerts are picked out for the Events tab; normal lines are not", () => {
  assert.equal(classify("send failed: Instagram send failed 400: (#200) API access blocked.").level, "ALERT");
  assert.match(classify("send failed: API access blocked").what, /confirm the developer account/);
  assert.equal(classify('send failed: {"error":{"message":"Error validating access token","code":190}}').level, "ALERT");
  assert.equal(classify("resolved 123: error (m, search on) 402 Your prepayment credits are depleted").level, "ALERT");
  assert.equal(classify("resolved 123: error (m, search on) timeout").level, "ERROR");
  assert.equal(classify("sheet lookup failed: Sheet answered non-JSON (500)").level, "ERROR");
  assert.equal(classify("resolved 123: found (m, search on, tokens in 600 out 100 think 0)"), null);
  assert.equal(classify('done: {"action":"answered"}'), null);
});

import { fetchCreator } from "../lib/instagram.js";

test("creator: oEmbed first, then the embed page; says why when both fail", async () => {
  const urls = [];
  const fake = (answers) => async (url) => { urls.push(url); const a = answers.shift(); if (a instanceof Error) throw a; return a; };
  const json = (o) => ({ ok: true, status: 200, json: async () => o });
  const html = (t) => ({ ok: true, status: 200, text: async () => t });
  const no = (status) => ({ ok: false, status });

  assert.equal(await fetchCreator("https://www.instagram.com/reel/ABC/", { fetchImpl: fake([json({ author_name: "maker" })]) }), "maker");
  assert.equal(await fetchCreator("https://www.instagram.com/reel/ABC/?igsh=x", { fetchImpl: fake([no(429), html('<a class="UsernameText" href="#">other.maker</a>')]) }), "other.maker");
  assert.match(urls.at(-1), /\/p\/ABC\/embed\/captioned\//);

  const logs = [];
  assert.equal(await fetchCreator("https://www.instagram.com/reel/ABC/", { fetchImpl: fake([no(401), new Error("boom")]), log: (l) => logs.push(l) }), null);
  assert.match(logs[0], /creator not found for ABC \(oembed: 401, embed: boom\)/);
  assert.equal(await fetchCreator("https://example.com/x", { fetchImpl: fake([]) }), null);
});
