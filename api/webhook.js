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
    console.log(`[ran in ${process.env.VERCEL_REGION ?? "?"}] ` + (formatReports(result.reports) || "(no messages in payload)"));
    const deps = realDeps();
    waitUntil(
      Promise.allSettled(result.reports.map((m) => handleMessage(m, deps)))
        .then((outcomes) =>
          outcomes.forEach((o) =>
            // FAILED lines are also saved to the Sheet's Events tab (see lib/events.js).
            deps.log(o.status === "fulfilled" ? `done: ${JSON.stringify(o.value)}` : `FAILED: ${o.reason?.message}`),
          ),
        )
        .then(() => deps.flush()),
    );
  } else {
    console.log(`[ran in ${process.env.VERCEL_REGION ?? "?"}] ${request.method} -> ${result.status}`);
  }
  return new Response(result.body, { status: result.status, headers: { "content-type": "text/plain" } });
}

export const GET = handle;
export const POST = handle;
