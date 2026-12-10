// The bot's webhook (Vercel Function). Answers Meta at once, then finds the
// resource, replies in the DM and logs to the Sheet in the background.

import { waitUntil } from "@vercel/functions";
import { handleWebhook, formatReports } from "../lib/webhook.js";
import { handleMessage } from "../lib/bot.js";
import { realDeps } from "../lib/deps.js";

async function handle(request) {
  const rawBody = request.method === "POST" ? await request.text() : "";
  const result = handleWebhook(
    { method: request.method, url: request.url, headers: Object.fromEntries(request.headers), rawBody },
    { verifyToken: process.env.VERIFY_TOKEN, appSecret: process.env.APP_SECRET },
  );

  if (request.method === "POST" && result.status === 200) {
    console.log(formatReports(result.reports) || "(no messages in payload)");
    for (const e of result.echoes ?? []) {
      console.log(`echo (sent by the account itself): from ${e.from} to ${e.to}${e.from === e.to ? " (to itself)" : ""}, ` +
        `attachments [${e.types.join(", ")}], text ${e.hasText ? "yes" : "no"}, sent by ${e.app ? "the bot" : "hand"}`);
    }
    const deps = realDeps();
    waitUntil(
      Promise.allSettled(result.reports.map((m) => handleMessage(m, deps))).then((outcomes) =>
        outcomes.forEach((o) =>
          console.log(o.status === "fulfilled" ? `done: ${JSON.stringify(o.value)}` : `FAILED: ${o.reason?.message}`),
        ),
      ),
    );
  } else {
    console.log(`${request.method} -> ${result.status}`);
  }
  return new Response(result.body, { status: result.status, headers: { "content-type": "text/plain" } });
}

export const GET = handle;
export const POST = handle;
