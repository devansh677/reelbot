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
  const r = await resolveReel(reel, { apiKey: "k", model: "slow", fallbackModel: "fast", timeoutMs: 50, client });
  assert.equal(r.status, "found");
  assert.equal(r.model, "fast");
  assert.ok(Date.now() - t0 < 1000);
  assert.deepEqual(calls.map((c) => c.model), ["slow", "fast"]);
});

test("an overloaded model (503) hands over to the fallback model", async () => {
  const calls = [];
  const client = fakeClient((model) => { if (model === "big") throw err(503); return good; }, calls);
  const r = await resolveReel(reel, { apiKey: "k", model: "big", fallbackModel: "lite", client });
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

test("when every try fails, the bot gets an error after at most three tries", async () => {
  const calls = [];
  const client = fakeClient(() => { throw err(503); }, calls);
  const r = await resolveReel(reel, { apiKey: "k", model: "a", fallbackModel: "b", client });
  assert.equal(r.status, "error");
  assert.equal(calls.length, 3);
});
