// Sample payloads follow the shape of Meta's Instagram messaging webhook docs.
// The real Week 1 test replaces these assumptions with what Instagram actually sends.

import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { handleWebhook, inspectPayload } from "../lib/webhook.js";

const wrap = (message) => ({
  object: "instagram",
  entry: [{ id: "17841400000000000", time: 1765350000000, messaging: [
    { sender: { id: "111" }, recipient: { id: "17841400000000000" }, timestamp: 1765350000000, message: { mid: "m1", ...message } },
  ] }],
});

const reel = wrap({
  attachments: [{ type: "ig_reel", payload: {
    reel_video_id: "3412345678901234567",
    title: "Comment SKILLS and I'll send you the repo 🚀 #ai",
    url: "https://lookaside.fbsbx.com/ig_messaging_cdn/?asset_id=123",
  } }],
});

test("shared reel with caption and video link is usable", () => {
  const [r] = inspectPayload(reel);
  assert.equal(r.kind, "ig_reel");
  assert.match(r.verdict, /^USABLE/);
  assert.equal(r.reelId, "3412345678901234567");
  assert.deepEqual(r.missing, ["creator"]);
});

test("reel without a video link is not usable", () => {
  const [r] = inspectPayload(wrap({ attachments: [{ type: "ig_reel", payload: { title: "hi" } }] }));
  assert.match(r.verdict, /^NOT USABLE/);
  assert.ok(r.missing.includes("videoUrl"));
});

test("unsupported message is reported, not dropped", () => {
  const [r] = inspectPayload(wrap({ is_unsupported: true }));
  assert.equal(r.kind, "unsupported");
});

test("plain text and photos are recognised as non-reels; echoes are skipped", () => {
  assert.match(inspectPayload(wrap({ text: "hello" }))[0].verdict, /plain text/);
  assert.match(inspectPayload(wrap({ attachments: [{ type: "image", payload: { url: "x" } }] }))[0].verdict, /NOT A REEL/);
  assert.equal(inspectPayload(wrap({ is_echo: true, text: "bot reply" })).length, 0);
});

test("messages in entry.changes (Meta's dashboard test format) are read too", () => {
  const payload = { object: "instagram", entry: [{ id: "0", changes: [
    { field: "messages", value: { sender: { id: "12334" }, message: { mid: "random_mid", text: "random_text" } } },
  ] }] };
  const [r] = inspectPayload(payload);
  assert.equal(r.text, "random_text");
  assert.equal(r.from, "12334");
});

test("verification handshake echoes the challenge only with the right token", () => {
  const url = "/api/webhook?hub.mode=subscribe&hub.verify_token=secret&hub.challenge=42";
  assert.deepEqual(handleWebhook({ method: "GET", url, headers: {}, rawBody: "" }, { verifyToken: "secret" }).body, "42");
  assert.equal(handleWebhook({ method: "GET", url, headers: {}, rawBody: "" }, { verifyToken: "other" }).status, 403);
});

test("signature check accepts Meta's HMAC and rejects anything else", () => {
  const rawBody = JSON.stringify(reel);
  const sig = "sha256=" + crypto.createHmac("sha256", "appsecret").update(rawBody).digest("hex");
  const env = { appSecret: "appsecret" };
  assert.equal(handleWebhook({ method: "POST", url: "/", headers: { "x-hub-signature-256": sig }, rawBody }, env).status, 200);
  assert.equal(handleWebhook({ method: "POST", url: "/", headers: { "x-hub-signature-256": "sha256=00" }, rawBody }, env).status, 401);
  assert.equal(handleWebhook({ method: "POST", url: "/", headers: {}, rawBody }, env).status, 401);
});

test("a signature of the right length but not hex is rejected, not a crash", async () => {
  const { signatureValid } = await import("../lib/webhook.js");
  assert.equal(signatureValid("{}", "sha256=" + "z".repeat(64), "secret"), false);
});

test("echoes are listed for the log but never become reports", async () => {
  const { listEchoes } = await import("../lib/webhook.js");
  const payload = { entry: [{ messaging: [{ sender: { id: "A" }, recipient: { id: "A" }, message: { is_echo: true, attachments: [{ type: "ig_reel", payload: {} }] } }] }] };
  assert.equal(inspectPayload(payload).length, 0);
  assert.deepEqual(listEchoes(payload), [{ from: "A", to: "A", types: ["ig_reel"], hasText: false, app: null }]);
});
