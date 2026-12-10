// Runs the real bot logic on the saved test reels with real Gemini and real creator
// lookup, but prints the replies and Sheet rows instead of sending them.
//   node --env-file=.env compare/dry-run.js

import { readFile } from "node:fs/promises";
import { handleMessage } from "../lib/bot.js";
import { realDeps } from "../lib/deps.js";

const reels = JSON.parse(await readFile(new URL("../test/fixtures/week1-reels.json", import.meta.url), "utf8"));
const deps = {
  ...realDeps(process.env, (m) => { if (m.startsWith("resolved")) console.log(m); }),
  isOwner: () => true,
  send: async (_to, text) => console.log(`\n--- reply ---\n${text}`),
  lookup: async () => null,
  findLinks: async () => [],
  append: async (row) => console.log(`--- sheet row ---\n${JSON.stringify({ ...row, resource_link: row.resource_link.split("\n").length + " link(s)" })}`),
};

for (const r of reels) {
  console.log(`\n================ ${r.id} (expected: ${r.expected})`);
  const t0 = Date.now();
  await handleMessage({ from: "dry", kind: r.type, caption: r.caption, permalink: r.permalink, reelId: r.id, creator: null }, deps);
  console.log(`(${((Date.now() - t0) / 1000).toFixed(1)} s)`);
}
