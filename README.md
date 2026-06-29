# Batik Air — Complaint Bot (Railway)

Always-on Telegram bot. Flow: **language → issue type → phone → description**.
Saves each complaint to Postgres, posts a ticket to the agents' group, and posts a
monthly top-issues report to the group on the 1st of each month at 09:00 (Tashkent).

Uses **long polling** — no webhook, no public URL.

## Files
- `index.js` — the bot
- `package.json` — dependencies
- `.env.example` — the variables you need to set

## Deploy on Railway

1. Put these files in a GitHub repo (e.g. `batik-bot`).
2. On https://railway.app → **New Project → Deploy from GitHub repo** → pick the repo.
3. In the project, click **+ New → Database → Add PostgreSQL**.
4. Open your **bot service → Variables** and add:
   - `BOT_TOKEN` = your BotFather token
   - `GROUP_CHAT_ID` = the agents' group id (negative number, e.g. `-1001234567890`)
   - `DATABASE_URL` = `${{Postgres.DATABASE_URL}}`  (references the database you added)
   - `TZ` = `Asia/Tashkent`
5. Railway auto-runs `npm install` then `npm start`. Open **Deployments → Logs**;
   you should see `✅ Batik complaint bot started`.
6. The bot creates its database table automatically on first run.

## Test
- Open the bot in Telegram, send `/start`, go through the flow.
- Confirm a ticket appears in the agents' group, and (optional) check the `complaints`
  table in Railway's Postgres.
- To test the monthly report immediately, send `/reportnow` **inside the agents' group**.

## Notes
- The bot deletes any old webhook on startup, so it won't conflict with the previous
  Apps Script setup. You can delete that Apps Script project (and its monthly trigger)
  now — Railway owns everything.
- A VPS works the same way: `npm install` then `node index.js` (use pm2 to keep it alive).
- QR code: point it at `https://t.me/<your_bot>`.
