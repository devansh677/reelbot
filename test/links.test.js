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
