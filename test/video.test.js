import { test } from "node:test";
import assert from "node:assert/strict";
import { reelFromApify, watchVideo, usefulComments } from "../lib/video.js";
import { githubRepo, repoFacts } from "../lib/links.js";

test("Apify: asks for the one reel, returns video and creator; errors are thrown", async () => {
  let sent;
  const fetchImpl = async (url, init) => { sent = { url, init }; return { ok: true, json: async () => [{ videoUrl: "https://cdn/v.mp4", ownerUsername: "maker", caption: "c", videoDuration: 40 }] }; };
  const r = await reelFromApify("https://www.instagram.com/reel/ABC/", { token: "t", fetchImpl });
  assert.deepEqual(r, { videoUrl: "https://cdn/v.mp4", creator: "maker", caption: "c", seconds: 40, comments: "" });
  assert.equal(sent.init.headers.authorization, "Bearer t");
  assert.doesNotMatch(sent.url, /token=/); // the token never goes in the URL
  assert.deepEqual(JSON.parse(sent.init.body).username, ["https://www.instagram.com/reel/ABC/"]);
  await assert.rejects(reelFromApify("x", { token: "t", fetchImpl: async () => ({ ok: true, json: async () => [{ error: "not_found", errorDescription: "Post does not exist" }] }) }), /Post does not exist/);
  assert.equal(await reelFromApify("x", { token: "" }), null);
});

test("watchVideo: sends the video to Gemini and reads the names; NONE means nothing", async () => {
  const video = { ok: true, arrayBuffer: async () => new Uint8Array([1, 2, 3]).buffer };
  let req;
  const client = (text) => ({ models: { generateContent: async (r) => { req = r; return { text, usageMetadata: { promptTokenCount: 5000, candidatesTokenCount: 20 } }; } } });
  const a = await watchVideo("https://cdn/v.mp4", { fetchImpl: async () => video, client: client("JobPilot\n jobpilot.app \n") });
  assert.equal(a.names, "JobPilot\njobpilot.app");
  assert.deepEqual(a.usage, { in: 5000, out: 20 });
  assert.equal(req.contents[0].parts[0].inlineData.mimeType, "video/mp4");
  assert.equal(req.config.mediaResolution, "MEDIA_RESOLUTION_LOW");
  assert.equal((await watchVideo("u", { fetchImpl: async () => video, client: client("NONE") })).names, "");
  await assert.rejects(watchVideo("u", { fetchImpl: async () => ({ ok: false, status: 403 }), client: client("x") }), /403/);
});

test("comments: the creator's own first, then ones with a link; chatter is dropped", () => {
  const c = usefulComments({
    ownerUsername: "maker",
    firstComment: "🔥🔥",
    latestComments: [
      { ownerUsername: "fan", text: "OFFER" },
      { ownerUsername: "helper", text: "it's at jobpilot.app btw" },
      { ownerUsername: "maker", text: "Link: https://jobpilot.app" },
    ],
  });
  assert.equal(c, "@maker (creator): Link: https://jobpilot.app\n@helper: it's at jobpilot.app btw");
  assert.equal(usefulComments({}), "");
});

test("GitHub facts: stars and last update in a few words; non-repo links and failures give null", async () => {
  assert.equal(githubRepo("https://github.com/a/b-c.git"), "a/b-c");
  assert.equal(githubRepo("https://github.com/a/b/tree/main"), "a/b");
  assert.equal(githubRepo("https://github.com/topics/ai"), null);
  assert.equal(githubRepo("https://gitlab.com/a/b"), null);
  const now = Date.parse("2026-12-11T00:00:00Z");
  const gh = (o) => async () => ({ ok: true, json: async () => o });
  assert.equal(await repoFacts("https://github.com/a/b", { now, fetchImpl: gh({ stargazers_count: 12345, pushed_at: "2026-12-08T00:00:00Z" }) }), "⭐ 12k · updated 3d ago");
  assert.equal(await repoFacts("https://github.com/a/b", { now, fetchImpl: gh({ stargazers_count: 1520, pushed_at: "2024-01-01T00:00:00Z", archived: true }) }), "⭐ 1.5k · updated 3y ago · archived");
  assert.equal(await repoFacts("https://github.com/a/b", { fetchImpl: async () => ({ ok: false, status: 403 }) }), null);
  assert.equal(await repoFacts("https://example.com", {}), null);
});

test("watchVideo drops filler and bullets from the model's list", async () => {
  const video = { ok: true, arrayBuffer: async () => new Uint8Array([1]).buffer };
  const client = { models: { generateContent: async () => ({ text: "Sure, here are the items named in the reel:\n- KIMI\n* ChatGPT\n1. K2.6 Agent Swarm" }) } };
  assert.equal((await watchVideo("u", { fetchImpl: async () => video, client })).names, "KIMI\nChatGPT\nK2.6 Agent Swarm");
});

test("watchVideo splits the names from the notes", async () => {
  const video = { ok: true, arrayBuffer: async () => new Uint8Array([1]).buffer };
  const client = { models: { generateContent: async () => ({ text: "NONE\n---\nExport your data, then paste this prompt: \"Score my contacts\"." }) } };
  const r = await watchVideo("u", { fetchImpl: async () => video, client });
  assert.equal(r.names, "");
  assert.match(r.notes, /Score my contacts/);
});


import { pageLinks, profileFromApify } from "../lib/bio.js";

test("pageLinks reads Linktree-style JSON and plain links, without duplicates or assets", () => {
  const html = `<script id="__NEXT_DATA__">{"links":[{"id":1,"title":"Free AI Guide","url":"https:\\/\\/guide.example.com\\/free?a=1\\u0026b=2"},{"title":"YouTube","url":"https://youtube.com/@x"}]}</script>
    <a href="https://guide.example.com/free?a=1&amp;b=2">Free AI Guide</a>
    <a class="x" href="https://shop.example.com/p"><span>Notion <b>Templates</b></span></a>
    <link href="https://cdn.example.com/a.css"><a href="https://linktr.ee/s/about">About</a>`;
  assert.deepEqual(pageLinks(html), [
    { title: "Free AI Guide", url: "https://guide.example.com/free?a=1&b=2" },
    { title: "YouTube", url: "https://youtube.com/@x" },
    { title: "Notion Templates", url: "https://shop.example.com/p" },
  ]);
});

test("profileFromApify sends the username with the token in a header and returns bio links", async () => {
  let req;
  const fetchImpl = async (url, opts) => { req = { url, opts }; return { ok: true, json: async () => [{ biography: "Free AI stuff", externalUrl: "https://linktr.ee/x", externalUrls: [{ url: "https://linktr.ee/x" }, { url: "https://x.dev" }] }] }; };
  const p = await profileFromApify("someone", { token: "tok", fetchImpl });
  assert.doesNotMatch(req.url, /tok/);
  assert.equal(req.opts.headers.authorization, "Bearer tok");
  assert.deepEqual(JSON.parse(req.opts.body), { usernames: ["someone"] });
  assert.deepEqual(p, { bio: "Free AI stuff", urls: ["https://linktr.ee/x", "https://x.dev"] });
});
