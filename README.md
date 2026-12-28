# Fox Inu Raid Bot + Mini App (v3)

Zero dependencies. Needs Node 18+. Files: `index.js`, `package.json`, `public/index.html`.

## Deploy on Render (Web Service)
1. Put these files in a GitHub repo (keep `index.html` inside the `public` folder).
2. Render -> Web Service. Build: `npm install`  Start: `npm start`.
3. Environment: `BOT_TOKEN` and `MINIAPP_SHORTNAME` (the short name you gave BotFather in /newapp).
4. Only ONE copy of the bot may run with this token. Use /revoke in @BotFather if unsure.

## BotFather
/newapp -> pick the bot -> title -> description -> photo -> /empty for GIF -> Web App URL = your Render URL -> short name.

## Group commands
/raid <x link> [2h|90m] · /endraid · /extend [min] · /ping · /app · /stats · /help
(/raid uses the group's saved defaults: duration, targets, pin.)

## Mini App
- Raiders: guided mode, random comment, share, live activity, comment ideas, opt-in reminders, "my raids" counter.
- Admins: start or schedule raids, presets, group settings (defaults + auto reminders), edit a live raid,
  remove a raider, copy or post a raid report.

## Notes
- Reminders are DMs: users must allow messages (the app asks) or press Start in the bot chat.
- Render free tier sleeps after ~15 min idle; ping `/healthz` with a free uptime monitor.
- Data lives in `data/raidbot.json`. Free Render disks are wiped on redeploy; attach a disk and set `DATA_DIR` to keep it.
