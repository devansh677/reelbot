// Local webhook server: same bot as api/webhook.js. Saves every raw payload to payloads/.
// Run: VERIFY_TOKEN=... APP_SECRET=... node server.js   (then expose port 3000 with a tunnel)

import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { handleWebhook, formatReports } from "./lib/webhook.js";
import { handleMessage } from "./lib/bot.js";
import { realDeps } from "./lib/deps.js";

const PORT = Number(process.env.PORT ?? 3000);
const env = { verifyToken: process.env.VERIFY_TOKEN, appSecret: process.env.APP_SECRET };
const PAYLOAD_DIR = path.join(import.meta.dirname, "payloads");

if (!env.verifyToken) console.warn("VERIFY_TOKEN is not set: Meta's verification handshake will fail.");
if (!env.appSecret) console.warn("APP_SECRET is not set: payload signatures will not be checked.");

http
  .createServer((req, res) => {
    let rawBody = "";
    req.on("data", (chunk) => (rawBody += chunk));
    req.on("end", () => {
      const result = handleWebhook(
        { method: req.method, url: req.url, headers: req.headers, rawBody },
        env,
      );
      res.writeHead(result.status, { "content-type": "text/plain" });
      res.end(result.body);

      const stamp = new Date().toISOString();
      if (req.method === "POST") {
        console.log(`\n[${stamp}] POST ${result.status}`);
        if (result.status === 200) {
          fs.mkdirSync(PAYLOAD_DIR, { recursive: true });
          const file = path.join(PAYLOAD_DIR, `${stamp.replace(/[:.]/g, "-")}.json`);
          fs.writeFileSync(file, rawBody);
          console.log(formatReports(result.reports) || "(no messages in payload)");
          console.log(`   raw payload saved: ${path.relative(process.cwd(), file)}`);
          const deps = realDeps();
          for (const m of result.reports) {
            handleMessage(m, deps).then(
              (v) => console.log(`   done: ${JSON.stringify(v)}`),
              (e) => console.log(`   FAILED: ${e.message}`),
            );
          }
        }
      } else {
        console.log(`[${stamp}] ${req.method} ${req.url} -> ${result.status}`);
      }
    });
  })
  .listen(PORT, () => console.log(`Webhook test server listening on http://localhost:${PORT}`));
