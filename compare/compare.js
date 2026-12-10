// Runs the same "find the resource" task on Gemini (free tier) and Claude Haiku 5.5
// for every reel in test/fixtures/week1-reels.json, and writes a side-by-side report.
//
//   node --env-file=.env compare/compare.js            # both
//   node --env-file=.env compare/compare.js gemini     # one only
//
// Needs GEMINI_API_KEY and/or ANTHROPIC_API_KEY in .env. GEMINI_MODEL is optional.

import { readFile, writeFile, mkdir } from "node:fs/promises";
import Anthropic from "@anthropic-ai/sdk";
import { GoogleGenAI } from "@google/genai";

const root = new URL("..", import.meta.url);
const reels = JSON.parse(await readFile(new URL("test/fixtures/week1-reels.json", root), "utf8"));
const only = process.argv[2];

const INSTRUCTIONS = `You help someone who saves "comment to get" Instagram reels. The creator promises a link if you comment a keyword. Your job: find the promised resource yourself on the open web, so they never have to comment.

Use web search. Prefer the official source (GitHub repo, product site, docs). Never invent a URL: only give links you saw in search results or that are written in the caption.

If the resource is only available by DM, behind a waitlist, or cannot be identified, say so honestly.

Answer with ONLY a JSON object, no other text:
{
  "resource_name": "short name, or a comma-separated list if several",
  "resource_links": ["url", "..."],
  "summary": "one line: what it is and why it's useful",
  "type": "github | tool | app | article | course | prompt | other",
  "status": "found | partly_found | gated | not_found",
  "keyword": "the comment keyword, if any",
  "reply": "the short DM reply the bot would send (max 600 characters)"
}`;

function userPrompt(reel) {
  return `Reel type: ${reel.type}
Creator: ${reel.creator ?? "unknown"}
Reel link: ${reel.permalink ?? "none"}
Caption:
"""
${reel.caption}
"""`;
}

function parseJson(text) {
  const m = text.match(/\{[\s\S]*\}/);
  if (!m) return { error: "no JSON in answer", raw: text.slice(0, 500) };
  try { return JSON.parse(m[0]); } catch { return { error: "bad JSON", raw: m[0].slice(0, 500) }; }
}

// ---------- Claude Haiku 5.5 ----------
const HAIKU_IN = 0.10 / 1e6, HAIKU_OUT = 0.50 / 1e6, SEARCH = 0.01;

async function runClaude(reel) {
  const client = new Anthropic();
  const messages = [{ role: "user", content: userPrompt(reel) }];
  const usage = { input: 0, output: 0, searches: 0 };
  let msg;
  for (let i = 0; i < 4; i++) {           // resume pause_turn a few times at most
    msg = await client.messages.create({
      model: "claude-haiku-5-5",
      max_tokens: 8000,
      system: INSTRUCTIONS,
      tools: [
        { type: "web_search_20260318", name: "web_search", max_uses: 3 },
        { type: "web_fetch_20260318", name: "web_fetch", max_uses: 3, max_content_tokens: 8000 },
      ],
      messages,
    });
    usage.input += msg.usage.input_tokens + (msg.usage.cache_read_input_tokens ?? 0) + (msg.usage.cache_creation_input_tokens ?? 0);
    usage.output += msg.usage.output_tokens;
    usage.searches += msg.usage.server_tool_use?.web_search_requests ?? 0;
    if (msg.stop_reason !== "pause_turn") break;
    messages.push({ role: "assistant", content: msg.content });
  }
  const text = msg.content.filter((b) => b.type === "text").map((b) => b.text).join("\n");
  const usd = usage.input * HAIKU_IN + usage.output * HAIKU_OUT + usage.searches * SEARCH;
  return { answer: parseJson(text), stop: msg.stop_reason, usage, usd };
}

// ---------- Gemini (free tier) ----------
async function runGemini(reel) {
  const ai = new GoogleGenAI({ apiKey: process.env.GEMINI_API_KEY });
  const model = process.env.GEMINI_MODEL || "gemini-flash-latest";
  const res = await ai.models.generateContent({
    model,
    contents: userPrompt(reel),
    config: {
      systemInstruction: INSTRUCTIONS,
      // GEMINI_SEARCH=0 runs without Google Search (the free key has no search quota)
      ...(process.env.GEMINI_SEARCH === "0" ? {} : { tools: [{ googleSearch: {} }] }),
    },
  });
  const grounding = res.candidates?.[0]?.groundingMetadata;
  return {
    model,
    answer: parseJson(res.text ?? ""),
    searches: grounding?.webSearchQueries ?? [],
    usage: res.usageMetadata,
  };
}

// ---------- run ----------
const runners = { gemini: runGemini, claude: runClaude };
const keys = { gemini: "GEMINI_API_KEY", claude: "ANTHROPIC_API_KEY" };
const results = [];

for (const reel of reels) {
  const row = { id: reel.id, expected: reel.expected };
  for (const [name, fn] of Object.entries(runners)) {
    if (only && only !== name) continue;
    if (!process.env[keys[name]]) { row[name] = { skipped: `${keys[name]} not set` }; continue; }
    const t0 = Date.now();
    try { row[name] = { ...(await fn(reel)), seconds: (Date.now() - t0) / 1000 }; }
    catch (e) { row[name] = { error: `${e.status ?? ""} ${e.message}`.trim(), seconds: (Date.now() - t0) / 1000 }; }
    const a = row[name].answer;
    console.log(`${reel.id.padEnd(12)} ${name.padEnd(7)} ${row[name].error ?? row[name].skipped ?? `${a?.status} | ${a?.resource_name} | ${(a?.resource_links ?? []).join(" ")}`}`);
  }
  results.push(row);
}

await mkdir(new URL("compare/results/", root), { recursive: true });
const out = new URL(`compare/results/${new Date().toISOString().replace(/[:.]/g, "-")}.json`, root);
await writeFile(out, JSON.stringify(results, null, 2));
const claudeUsd = results.reduce((s, r) => s + (r.claude?.usd ?? 0), 0);
console.log(`\nSaved ${out.pathname}`);
if (claudeUsd) console.log(`Claude cost for this run: $${claudeUsd.toFixed(4)} (≈ ₹${(claudeUsd * 90).toFixed(2)})`);
