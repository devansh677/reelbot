import { test } from "node:test";
import assert from "node:assert/strict";
import { resolveReel } from "../lib/resolve.js";

const reel = { kind: "ig_reel", caption: "Comment AGENT for the repo", permalink: "https://www.instagram.com/reel/x/", creator: "c" };
const good = JSON.stringify({ resource_name: "Repo", resource_links: ["https://github.com/a/b"], summary: "s", type: "github", status: "found", keyword: "AGENT" });
const err = (status) => Object.assign(new Error(`status ${status}`), { status });

/** A fake Gemini: `script(model, key, search)` returns text, throws, or never answers. */
function fakeClient(script, calls) {
  return (key) => ({
    models: {
      generateContent: async ({ model, config }) => {
        const search = Boolean(config.tools);
        calls.push({ model, key, search });
        return { text: await script(model, key, search) };
      },
    },
  });
}

test("a model that never answers is given up on, and the fallback model answers", async () => {
  const calls = [];
  const client = fakeClient((model) => (model === "slow" ? new Promise(() => {}) : good), calls);
  const t0 = Date.now();
  const r = await resolveReel(reel, { apiKey: "k", model: "slow", fallbackModel: "fast", timeoutMs: 50, retryWaitMs: 0, client });
  assert.equal(r.status, "found");
  assert.equal(r.model, "fast");
  assert.ok(Date.now() - t0 < 3000);
  assert.deepEqual(calls.map((c) => c.model), ["slow", "fast"]);
});

test("an overloaded model (503) hands over to the fallback model", async () => {
  const calls = [];
  const client = fakeClient((model) => { if (model === "big") throw err(503); return good; }, calls);
  const r = await resolveReel(reel, { apiKey: "k", model: "big", fallbackModel: "lite", retryWaitMs: 0, client });
  assert.equal(r.status, "found");
  assert.equal(r.model, "lite");
  assert.equal(r.searched, true);
});

test("an empty prepaid balance switches to the backup key without search", async () => {
  const calls = [];
  const client = fakeClient((model, key) => { if (key === "paid") throw err(402); return good; }, calls);
  const r = await resolveReel(reel, { apiKey: "paid", backupKey: "free", model: "m", client });
  assert.equal(r.status, "found");
  assert.equal(r.backupKey, true);
  assert.equal(r.searched, false);
  assert.deepEqual(calls.map((c) => [c.key, c.search]), [["paid", true], ["free", false]]);
});

test("with no backup key, an empty balance is reported as an error, not retried forever", async () => {
  const calls = [];
  const client = fakeClient(() => { throw err(402); }, calls);
  const r = await resolveReel(reel, { apiKey: "paid", model: "m", client });
  assert.equal(r.status, "error");
  assert.match(r.error, /402/);
  assert.equal(calls.length, 1);
});

test("when every try fails, the bot gets an error after at most two tries", async () => {
  const calls = [];
  const client = fakeClient(() => { throw err(503); }, calls);
  const r = await resolveReel(reel, { apiKey: "k", model: "a", fallbackModel: "b", retryWaitMs: 0, client });
  assert.equal(r.status, "error");
  assert.equal(calls.length, 2);
});

const gated = JSON.stringify({ resource_name: "Kit", resource_links: [], summary: "s", type: "other", status: "gated", keyword: "KIT" });

test("the stronger model is only asked when the cheap one doesn't find the resource", async () => {
  const calls = [];
  const client = fakeClient(() => good, calls);
  const r = await resolveReel(reel, { apiKey: "k", model: "lite", escalateModel: "flash", client });
  assert.equal(r.status, "found");
  assert.deepEqual(calls.map((c) => c.model), ["lite"]);
  assert.equal(r.escalated, undefined);
});

test("a gated answer is checked by the stronger model, whose better answer wins", async () => {
  const calls = [];
  const client = fakeClient((model) => (model === "lite" ? gated : good), calls);
  const r = await resolveReel(reel, { apiKey: "k", model: "lite", escalateModel: "flash", client });
  assert.equal(r.status, "found");
  assert.equal(r.escalated, true);
  assert.deepEqual(calls.map((c) => c.model), ["lite", "flash"]);
});

test("if the stronger model does no better, the cheap answer stands", async () => {
  const calls = [];
  const client = fakeClient(() => gated, calls);
  const r = await resolveReel(reel, { apiKey: "k", model: "lite", escalateModel: "flash", client });
  assert.equal(r.status, "gated");
  assert.equal(r.escalated, undefined);
  assert.equal(calls.length, 2);
});

test("links that don't exist are dropped, and a 'found' with none left becomes not found", async () => {
  const calls = [];
  const two = JSON.stringify({ resource_name: "R", resource_links: ["https://github.com/a/b", "https://github.com/made/up"], summary: "s", type: "github", status: "found", keyword: "" });
  const linkOk = async (u) => !u.includes("made/up");
  const r = await resolveReel(reel, { apiKey: "k", model: "lite", client: fakeClient(() => two, calls), linkOk });
  assert.deepEqual(r.resource_links, ["https://github.com/a/b"]);
  assert.equal(r.droppedLinks, 1);
  assert.equal(r.status, "found");
  const none = await resolveReel(reel, { apiKey: "k", model: "lite", client: fakeClient(() => two, []), linkOk: async () => false });
  assert.equal(none.status, "not_found");
});

test("token use is counted across tries", async () => {
  const client = () => ({ models: { generateContent: async () => ({ text: good, usageMetadata: { promptTokenCount: 600, candidatesTokenCount: 100, thoughtsTokenCount: 0 } }) } });
  const r = await resolveReel(reel, { apiKey: "k", model: "lite", client });
  assert.deepEqual(r.usage, { in: 600, out: 100, think: 0, calls: 1 });
});

test("an overloaded stronger model gets one quick try, then the cheap answer stands", async () => {
  const calls = [];
  const client = fakeClient((model) => { if (model === "flash") throw err(503); return gated; }, calls);
  const r = await resolveReel(reel, { apiKey: "k", model: "lite", escalateModel: "flash", client });
  assert.equal(r.status, "gated");
  assert.deepEqual(calls.map((c) => c.model), ["lite", "flash"]);
});

test("without search (backup key), the stronger model isn't asked: it could only guess links", async () => {
  const calls = [];
  const client = fakeClient((model, key) => { if (key === "paid-2") throw err(402); return gated; }, calls);
  const r = await resolveReel(reel, { apiKey: "paid-2", backupKey: "free", model: "lite", escalateModel: "flash", client });
  assert.equal(r.status, "gated");
  assert.deepEqual(calls.map((c) => c.model), ["lite", "lite"]);
});

test("a link both models give is checked only once", async () => {
  const partly = JSON.stringify({ resource_name: "R", resource_links: ["https://github.com/a/b"], summary: "s", type: "github", status: "partly_found", keyword: "" });
  const checked = [];
  const linkOk = async (u) => { checked.push(u); return true; };
  const client = fakeClient((model) => (model === "lite" ? partly : good), []);
  const r = await resolveReel(reel, { apiKey: "k", model: "lite", escalateModel: "flash", client, linkOk });
  assert.equal(r.status, "found");
  assert.deepEqual(checked, ["https://github.com/a/b"]);
});

test("a 429 is first waited out with search kept; search is dropped only as the last try", async () => {
  const calls = [];
  let n = 0;
  const client = fakeClient(() => { if (n++ === 0) throw err(429); return good; }, calls);
  const r = await resolveReel(reel, { apiKey: "k", model: "a", fallbackModel: "b", retryWaitMs: 0, client });
  assert.equal(r.status, "found");
  assert.deepEqual(calls.map((c) => [c.model, c.search]), [["a", true], ["b", true]]);

  const calls2 = [];
  const client2 = fakeClient((_m, _k, search) => { if (search) throw err(429); return good; }, calls2);
  const r2 = await resolveReel(reel, { apiKey: "k", model: "a", fallbackModel: "b", retryWaitMs: 0, client: client2 });
  assert.equal(r2.searched, false);
  assert.deepEqual(calls2.map((c) => [c.model, c.search]), [["a", true], ["b", true], ["b", false]]);
});

test("a slow stronger model is given up on at its own, shorter limit", async () => {
  const client = fakeClient((model) => (model === "flash" ? new Promise(() => {}) : gated), []);
  const t0 = Date.now();
  const r = await resolveReel(reel, { apiKey: "k", model: "lite", escalateModel: "flash", escalateTimeoutMs: 50, client });
  assert.equal(r.status, "gated");
  assert.ok(Date.now() - t0 < 1000);
});

test("after an empty balance, the next reel goes straight to the backup key", async () => {
  const calls = [];
  const client = fakeClient((model, key) => { if (key === "paid-3") throw err(402); return good; }, calls);
  await resolveReel(reel, { apiKey: "paid-3", backupKey: "free", model: "m", client });
  const r = await resolveReel(reel, { apiKey: "paid-3", backupKey: "free", model: "m", client });
  assert.equal(r.backupKey, true);
  assert.deepEqual(calls.map((c) => c.key), ["paid-3", "free", "free"]);
});
