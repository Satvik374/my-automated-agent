# Always-on AI agent (Gmail + Discord)

A small Node service that answers your incoming **Gmail** and **Discord** messages
instantly with an AI, and stays online 24/7. It never creates drafts — replies are
transmitted the moment they are written.

```
   Gmail ──IMAP IDLE push──────┐
                               ├──► local event queue ──► AI (only on a real event) ──► reply
   Discord ──Gateway websocket─┘
                 ▲
         no polling, no AI calls, no tokens while idle
```

---

## 1. How it keeps token usage near zero

This is the part you asked about: the AI is **not** asked to check whether mail or
messages have arrived. Two push channels do that for free, on-device:

| Layer | What it does | Token cost |
| --- | --- | --- |
| **IMAP IDLE** (`src/email.js`) | The Gmail connection stays in IDLE; Gmail pushes an `exists` notification the instant a mail lands | 0 |
| **Discord Gateway** (`src/discord.js`) | Websocket frames push `MESSAGE_CREATE` the instant a message is posted | 0 |
| **Local filters** (`classifyEmail`, `classifyMessage`) | Plain code drops newsletters, mailing lists, auto-responders, `no-reply@`, unmentioned channel chatter, bots, old mail | 0 |
| **Quoted-history stripper** | Removes `On ... wrote:` blocks and `>` quotes before the prompt is built | big saving per email |
| **Per-thread memory** | Only the last `AI_MAX_HISTORY` turns of that conversation are sent, never the whole mailbox | bounded |
| **`AI_DAILY_TOKEN_BUDGET`** | Hard daily ceiling; once hit the agent stops calling the AI instead of spending more | capped |

A slow safety-net mailbox check (`EMAIL_POLL_SECONDS`, default 300s) runs as plain
IMAP — it costs **no tokens** and exists only in case IDLE drops.

## 2. What it will not do (loop protection)

* Never replies to mail sent from your own address, or to its own Discord messages.
* Replies go to the `From` address, ignoring a differing `Reply-To` header, so a
  sender cannot aim AI-generated mail at a third party. Set
  `EMAIL_HONOR_REPLY_TO=true` to honour a differing `Reply-To` that also passes
  the allowlist / ignore-list / no-reply checks. Discord replies never ping
  `@everyone`, roles or users, whatever the model outputs.
* Ignores `Auto-Submitted`, `Precedence: bulk/list`, `List-Unsubscribe`, marketing headers.
* Ignores `no-reply@`, `mailer-daemon`, `notifications@`, `alerts@` style addresses.
* Rejects mail older than `EMAIL_MAX_AGE_MINUTES` (default 120) so a restart cannot
  fire off replies to yesterday's inbox.
* Caps replies to `EMAIL_MAX_REPLIES_PER_THREAD_PER_HOUR` (default 4) and
  `DISCORD_MAX_REPLIES_PER_CHANNEL_PER_MINUTE` (default 5).
* Marks outgoing replies `Auto-Submitted: auto-replied` so other auto-responders
  stay quiet instead of ping-ponging with you.
* Deduplicates by Gmail UID, `Message-ID` and Discord message ID — the same event is
  never answered twice, even across restarts (state in `DATA_DIR/state.json`).

Want to watch it before it goes live? `EMAIL_AUTO_SEND=false` plus `EMAIL_REVIEW_TO=you@gmail.com`
sends each suggested reply **to you** instead of the sender. Discussed drafts, no drafts folder.

## 3. Local quick start

```bash
npm install
cp .env.example .env      # Windows: copy .env.example .env
# fill in the values, then:
npm start                 # agent runs
npm run check             # 52 offline tests: filters, queue, mail building, health privacy
curl http://localhost:3000/healthz
```

### Required values

| Variable | Where to get it |
| --- | --- |
| `GMAIL_USER` | your full Gmail address |
| `GMAIL_APP_PASSWORD` | <https://myaccount.google.com/apppasswords> (needs 2-Step Verification). 16 characters, spaces are stripped for you. Used to **read** the inbox over IMAP. |
| `DISCORD_TOKEN` | <https://discord.com/developers/applications> → your app → Bot → Reset Token |
| `AI_API_KEY` | any OpenAI-compatible provider (OpenAI, OpenRouter, Groq, Together, local Ollama). Not needed if `AI_BASE_URL` points at localhost. |

## 4. Discord bot setup (two things people forget)

1. **Privileged intent.** In the Developer Portal → Bot → *Privileged Gateway Intents*,
   enable **Message Content Intent**. Without it the bot only ever sees empty messages
   (login fails with `disallowed intents`).
2. **Invite it.** OAuth2 → URL Generator → scopes `bot` + `applications.commands`,
   permissions *Send Messages*, *Read Message History*, *View Channels*. For DMs the
   scope `bot` is enough.

Default behaviour is deliberately stingy: **every DM is answered**, and in servers it
answers **only when @mentioned**. Set `DISCORD_REQUIRE_MENTION=false` to let it answer
every message in the channels you allow.

## 5. Deploying to Render

`render.yaml` is included — Dashboard → **New → Blueprint** → select this repo, then paste
the secrets when prompted.

### ⚠️ Read this before you deploy on the free plan

Render's free web services **cannot send outbound traffic on ports 25, 465 or 587** — the
SMTP ports. Reading mail works fine (IMAP 993 is open), but app-password SMTP replies would
fail. Two options:

* **Free plan (default in `render.yaml`):** send over the Gmail API on HTTPS 443 instead.
  Run this once on your machine to mint a refresh token:

  ```bash
  node scripts/gmail-oauth.js --test you@gmail.com
  ```

  It prints `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, `GOOGLE_REFRESH_TOKEN` and sets
  `MAIL_SEND_MODE=gmail-api`. Paste those into Render's environment. (Enable the *Gmail API*,
  create an OAuth client of type **Desktop app**, and add yourself as a test user on the
  consent screen. Keep `GMAIL_APP_PASSWORD` — that is still what reads your inbox.)
* **Paid instance:** leave `MAIL_SEND_MODE=auto` and the app password works directly.

### Keeping it awake

A free web service spins down after **15 minutes without inbound traffic**. `/healthz`
returns 200 with a minimal status JSON, so point any free uptime pinger (UptimeRobot,
cron-job.org, Better Stack) at it **every 5–10 minutes** - no credentials needed. Existing websocket traffic
(Discord's gateway heartbeat) also counts as inbound traffic, but do not rely on it alone.
On paid instances no keep-alive is needed.

### Things worth knowing

* **Ephemeral disk.** Free instances lose `DATA_DIR` on every redeploy/restart. The agent
  handles this: on first run it sets a UID baseline and ignores your existing inbox instead
  of answering it. Attach a persistent disk (paid) and set `DATA_DIR=/var/data` to preserve
  the cursor and dedupe list.
* **`/` and `/healthz` always return 200** while the process is alive, so a mistyped
  credential never fails a deploy; `/status` is the strict endpoint (503 while Gmail or
  Discord is offline) for uptime monitors.
* **Detailed status is operator-only.** Remote callers of `/healthz`/`/status` get a
  minimal `{ "status": ... }` body - the bot tag, mailbox, model, token use and last
  errors are not public. Set a long random `STATUS_TOKEN` (16+ characters) and send it
  as `Authorization: Bearer <token>` to see the full JSON over the network; without a
  token, detail is loopback-only (local `curl` still works). If you put the agent behind
  a same-host reverse proxy, set `STATUS_TOKEN` - otherwise every proxied caller looks
  local. Never put the token in a URL; query-string tokens are not accepted.
* **Never commit `.env`.** `.gitignore` already excludes it.

## 6. Operating it

`GET /healthz` (or `/status`) gives you everything at a glance - locally, or remotely
with your `STATUS_TOKEN` header (`curl -H "Authorization: Bearer $STATUS_TOKEN" ...`).
Unauthenticated remote callers only see `{ "status": "ok" }`:

```json
{
  "status": "ok",
  "imap": { "connected": true, "idle": true, "emailsSeen": 12, "repliesSent": 9, "skipped": 3 },
  "discord": { "ready": true, "tag": "helper#1234", "repliesSent": 4 },
  "ai": { "model": "gpt-4.1-mini", "calls": 13, "tokensIn": 8104, "tokensOut": 1201, "tokensToday": 9305 },
  "queue": { "accepted": 13, "completed": 13, "failed": 0, "duplicates": 1 }
}
```

`tokensIn`/`tokensOut` is your running cost meter; `duplicates` shows the loop guard working.

## 7. Troubleshooting

| Symptom | Cause / fix |
| --- | --- |
| `Invalid login: 535 ...` | Using your account password, not an App Password, or 2-Step Verification is off. |
| `disallowed intents` from Discord | Enable **Message Content Intent** in the Developer Portal. |
| `ECONNREFUSED ...:465` on Render | Free plan blocks SMTP — switch to `MAIL_SEND_MODE=gmail-api` (section 5). |
| Bot is online but never answers in a server | It needs an @mention (`DISCORD_REQUIRE_MENTION`) or the channel is not in `DISCORD_ALLOWED_CHANNEL_IDS`. |
| It answered nothing to a new email | Check `/healthz` → `imap.skipped` and raise `LOG_LEVEL=debug`; likely a bulk/auto-submitted/no-reply filter or the age limit. |
| Answers stopped mid-day | `ai.budgetSkips` — the daily token budget was reached. |
| Duplicate replies after a redeploy | Ephemeral disk cleared `state.json`; attach a persistent disk. |

## 8. Layout

```
src/index.js     wiring, startup banner, graceful shutdown
src/config.js    env parsing + validation (pure, testable)
src/bus.js       local event queue: dedupe, per-thread ordering, concurrency cap
src/email.js     IMAP IDLE watcher, guard rules, instant replies
src/discord.js   Gateway client, mention/DM rules, chunked replies
src/mailer.js    SMTP or Gmail-API sending (HTTPS)
src/llm.js       OpenAI-compatible chat client, prompts, token accounting
src/memory.js    per-thread conversation memory with TTL
src/state.js     crash-safe JSON state
src/health.js    /healthz + /status
scripts/smoke.js         offline test suite (npm run check)
scripts/gmail-oauth.js   one-time Gmail API refresh-token helper
```
