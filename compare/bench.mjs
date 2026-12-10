// Speed and token benchmark for one model over the week-1 reels.
// Run: GEMINI_API_KEY=... node compare/bench.mjs <model> [thinkingLevel]
import { readFile } from "node:fs/promises";
import { GoogleGenAI } from "@google/genai";
import * as R from "../lib/resolve.js";
const reels = JSON.parse(await readFile(new URL("../test/fixtures/week1-reels.json", import.meta.url), "utf8"));
reels.push({ id: "brody-agent", type: "ig_reel", caption: "Comment “Agent” and I’ll send this to you!\n\n#ai #claude", permalink: "https://www.instagram.com/reel/DgvSZZEBVSY/", creator: "brodyautomates" });
const ai = new GoogleGenAI({ apiKey: process.env.GEMINI_API_KEY });
const [model, tl] = process.argv.slice(2);
const tot = { in: 0, out: 0, think: 0, q: 0, s: 0 };
for (const r of reels) {
  const t0 = Date.now(); const cfg = { systemInstruction: R.INSTRUCTIONS, tools: [{ googleSearch: {} }] };
  if (tl) cfg.thinkingConfig = { thinkingLevel: tl };
  try {
    const res = await ai.models.generateContent({ model, contents: R.reelPrompt({ kind: r.type, caption: r.caption, permalink: r.permalink, creator: r.creator ?? null }), config: cfg });
    const u = res.usageMetadata ?? {}; const q = res.candidates?.[0]?.groundingMetadata?.webSearchQueries?.length ?? 0; const a = R.parseAnswer(res.text); const sec = (Date.now() - t0) / 1000;
    tot.in += u.promptTokenCount ?? 0; tot.out += u.candidatesTokenCount ?? 0; tot.think += u.thoughtsTokenCount ?? 0; tot.q += q; tot.s += sec;
    console.log(`${r.id.padEnd(12)} ${sec.toFixed(1)}s in=${u.promptTokenCount} out=${u.candidatesTokenCount} think=${u.thoughtsTokenCount ?? 0} searches=${q} -> ${a?.status} | ${(a?.resource_links ?? []).join(" ")}`);
  } catch (e) { console.log(`${r.id.padEnd(12)} ERROR ${e.status} ${String(e.message).slice(0, 80)}`); }
}
console.log(`TOTAL ${model} ${tl ?? ""}: ${JSON.stringify(tot)}`);
