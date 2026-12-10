// Which log lines are worth keeping in the Sheet's "Events" tab (Vercel keeps logs
// only for an hour). ALERT means the bot is stopped until someone acts.

const RULES = [
  [/API access blocked|5258005/i, "ALERT", "Meta blocked the app: open developers.facebook.com and confirm the developer account"],
  [/Error validating access token|session has expired|"code":\s*190\b|code=190\b/i, "ALERT", "Instagram token rejected: make a new system-user token"],
  [/\b402\b|prepayment credits are depleted/i, "ALERT", "Gemini credit is empty: top up in AI Studio (the backup key answers meanwhile, without search)"],
  [/^resolved \S+: error\b/, "ERROR", "Gemini lookup failed"],
  [/failed/i, "ERROR", "Something failed"],
];

/** {level, what, detail} for a log line worth recording, or null. */
export function classify(line) {
  const text = String(line ?? "");
  for (const [re, level, what] of RULES) if (re.test(text)) return { level, what, detail: text.slice(0, 1000) };
  return null;
}
