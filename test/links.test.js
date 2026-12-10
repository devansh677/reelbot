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
