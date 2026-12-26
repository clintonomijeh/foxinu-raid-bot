# Fox Inu Raid Bot + Mini App

Zero dependencies. Needs Node 18+.

## Deploy on Render (Web Service)
1. Upload these files to a GitHub repo (index.js, package.json, public/index.html).
2. Render -> New -> Web Service -> pick the repo.
   Build command: `npm install`   Start command: `npm start`
3. Environment variable: `BOT_TOKEN` (from @BotFather). Render sets the public URL itself.
4. Make sure no other copy of the bot is running anywhere (local PC, old services). Revoke the token with /revoke in @BotFather if unsure.

## BotFather setup (needed for the Mini App)
- `/newapp` -> choose your bot -> title -> description -> skip photo/gif -> Web App URL = your Render URL -> short name (e.g. `raid`).
- Set `MINIAPP_SHORTNAME=raid` in Render (same short name).
- Add the bot to your group as admin with Delete messages + Pin messages. Send `/app` in the group once.

## Commands (groups)
/raid <x link> [2h|90m] · /endraid · /extend [min] · /ping · /app · /stats · /help

## Notes
- Render free tier sleeps after ~15 min idle; use a free uptime pinger on `/healthz`.
- Data lives in `data/raidbot.json`. Free Render disks are wiped on redeploy; attach a disk and set DATA_DIR to keep history.
