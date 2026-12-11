import { test } from "node:test";
import assert from "node:assert/strict";
import { reelFromApify, watchVideo } from "../lib/video.js";

test("Apify: asks for the one reel, returns video and creator; errors are thrown", async () => {
  let sent;
  const fetchImpl = async (url, init) => { sent = { url, init }; return { ok: true, json: async () => [{ videoUrl: "https://cdn/v.mp4", ownerUsername: "maker", caption: "c", videoDuration: 40 }] }; };
  const r = await reelFromApify("https://www.instagram.com/reel/ABC/", { token: "t", fetchImpl });
  assert.deepEqual(r, { videoUrl: "https://cdn/v.mp4", creator: "maker", caption: "c", seconds: 40 });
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
