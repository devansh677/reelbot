# Reel Resource Bot

Get the link a "comment to get it" reel promises, without commenting, and keep every resource in one list.

## The problem

Instagram is full of reels that promise something useful, such as a GitHub repo, an AI tool, a template, a prompt pack or a course. Then they hold it back: *"Comment PLAN and I'll DM you the link."*

- **Commenting is the price.** Creators use these keywords to boost engagement, so getting the resource means commenting on your main account, sometimes following, and waiting for a DM that may come hours later or never.
- **Saved reels become a graveyard.** You tap save, meaning to come back later. Weeks later you have hundreds of saved reels and no idea which one had the repo you wanted.
- **The link usually isn't secret.** Most of these resources are public on GitHub, a product site or the creator's link-in-bio. Finding them yourself means pausing the video, reading tiny on-screen names and searching one by one.
- **Nothing is organised.** Links end up scattered across DMs from dozens of creators, with no summary of what each one was or why you saved it.

The result: useful resources are found, saved and then lost.

## The solution

This bot gets you the actual link without you commenting, and keeps everything in one list.

## What it does

You share a reel with a separate Instagram account (the resource account), and the bot takes it from there:

- **Finds the resource.** It reads the reel and its caption and searches the web for what's being offered, preferring the official source. It never makes up links.
- **Replies in your DM within seconds** with the resource name, a one-line summary and the link.
- **Saves it to a Google Sheet** with the date, reel, creator, resource, link, summary, type and status.
- **Keeps the list free of duplicates.** If another reel points to something you already have, the bot adds no row and tells you it's "already in your Sheet". Sharing the same reel twice returns the saved answer.
- **Handles DM-only resources.** If something truly is only sent by DM, the reply gives you the reel link and the keyword ready to copy. When the creator's DM arrives, the bot forwards it to you and fills in the link in the Sheet.
- **Ignores everyone else.** It only answers you, and creators it's waiting on.

## Tech stack

- **Node.js**, no framework: small plain modules, tested with Node's built-in test runner.
- **Vercel Functions** host the webhook. It answers Meta at once, then does the work in the background.
- **Instagram API (Meta Graph API)** receives the shared reels through webhooks, which are checked with HMAC signatures, and sends the DM replies.
- **Google Gemini with Google Search grounding** identifies the resource and finds its links.
- **Google Sheets with Apps Script** is the database: a small web app that looks up rows and adds them without duplicates.

## Engineering highlights

- **Fast and reliable webhooks.** Meta gets an answer straight away. The slow work (AI lookup, DM reply, Sheet logging) runs in the background, so Instagram never retries or turns the webhook off.
- **Secure by default.** Every webhook is checked with an HMAC-SHA256 signature compared in constant time. Strangers are ignored, and secrets live only in environment variables.
- **De-duplication that holds up when reels arrive at the same time.** Links are normalised, so the same GitHub repo matches however it's written. The Sheet re-checks for duplicates under a lock, so two reels arriving together can't add the same resource twice.
- **AI output treated as untrusted.** The model must answer in strict JSON. Search-result pages and made-up links are filtered out, and if search isn't available the bot falls back to working from the caption alone.
- **Tested without the internet.** Every outside service is passed in as a dependency, so 60+ tests run the real bot logic against fakes, including edge cases such as Instagram's 1,000-byte message limit and a failed send.

## Author

Built by [Devansh Aggarwal](https://github.com/devansh677). I'm looking for internship opportunities, so feel free to reach out on GitHub.
