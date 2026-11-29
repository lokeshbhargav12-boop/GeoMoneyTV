# Scheduled jobs & sync cadence

All background jobs are wired in BOTH schedulers and must stay in sync:

1. `server.js` — the in-process scheduler (runs when the app is started via
   `npm start` / `node server.js`, i.e. PM2 on Hostinger).
2. `vercel.json` — Vercel crons (only run when the app is deployed on Vercel).

| Job | Cadence | UTC | IST | Endpoint |
| --- | --- | --- | --- | --- |
| News / article sync | twice daily | 03:30 & 09:30 | 9:00 AM & 3:00 PM | `/api/cron/sync` (server.js `runNewsSync`) |
| Ticker sync | every 60 s | — | — | `/api/cron/ticker` (server.js only) |
| Coal desk sync | every 4 h | — | — | `/api/cron/coal` (server.js only) |
| Critical Materials report ("daily") | daily | 05:50 | 11:20 AM | `/api/cron/intelligence-report?type=daily` |
| Weekly Intelligence Report | Mondays | 06:00 | 11:30 AM | `/api/cron/intelligence-report?type=weekly` |
| The GeoMoney Brief | Mon / Wed / Fri | 06:30 | 12:00 PM | `/api/cron/newsletter` |

Notes:

- `/api/cron/sync` also refreshes tickers, YouTube videos (once a YouTube API
  key is configured in Admin → Settings), the energy-infrastructure cache and
  Critical Materials prices — so those refresh with the article sync, twice a
  day. The article sync also runs once ~15 s after every server boot.
- All cron endpoints accept requests when `CRON_SECRET` is unset; when it is
  set they require `Authorization: Bearer <CRON_SECRET>`.
- The report/newsletter jobs generate content with the configured AI provider
  and send via the SMTP settings in Admin → Settings. If either is missing the
  job fails and logs the reason in the PM2 log.

## Production checklist (Hostinger / PM2)

The in-process scheduler only fires while the Node process stays up:

```bash
export NVM_DIR="$HOME/.nvm"; [ -s "$NVM_DIR/nvm.sh" ] && . "$NVM_DIR/nvm.sh"
pm2 list                       # "geomoney" should be online with growing uptime
pm2 logs geomoney --lines 150  # look for "[Scheduler] … scheduled — next run at …"
```

- After deploying new code: `pm2 restart geomoney --update-env` — the schedule
  is read from server.js at boot.
- The process command must be `npm start` (= `node server.js`), NOT
  `next start` — `next start` has no scheduler.

### Fallback: external cron (recommended for guaranteed sends)

hPanel → Advanced → Cron Jobs can hit the endpoints directly, so sends do not
depend on the Node process staying alive. Replace `<SECRET>` with CRON_SECRET
(omit the header entirely when CRON_SECRET is unset):

```bash
30 3 * * *      curl -s -H "Authorization: Bearer <SECRET>" http://127.0.0.1:3000/api/cron/sync
30 9 * * *      curl -s -H "Authorization: Bearer <SECRET>" http://127.0.0.1:3000/api/cron/sync
50 5 * * *      curl -s -H "Authorization: Bearer <SECRET>" http://127.0.0.1:3000/api/cron/intelligence-report?type=daily
0 6 * * 1       curl -s -H "Authorization: Bearer <SECRET>" http://127.0.0.1:3000/api/cron/intelligence-report?type=weekly
30 6 * * 1,3,5  curl -s -H "Authorization: Bearer <SECRET>" http://127.0.0.1:3000/api/cron/newsletter
```

Verify a send: `pm2 logs geomoney | grep -i "sent"`, or check Admin →
Newsletters / the `NewsletterReport` table.
