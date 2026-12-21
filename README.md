# openclaw-browser-maintenance

[Русская версия](README.ru.md)

**Keep the OpenClaw browser fast and stable under 24/7 automation, without breaking running jobs.**

If your agent drives the OpenClaw-managed Chrome around the clock, through `openclaw browser`, CDP, scrapers or page observers, the profile slowly fills with caches, service workers and storage. After a few days pages load slowly, CDP calls time out and tabs hang. Restarting fixes it. Restarting under a running job breaks the job.

`browser_maintenance.mjs` restarts at a safe moment. It pauses your dispatcher, defers while jobs run, stops the browser, cleans the profile (caches only, or the full profile), starts it again and waits for CDP. It **always** restores the browser and removes the pause, even after a failure.

```bash
node skills/openclaw-browser-maintenance/scripts/browser_maintenance.mjs --config maintenance.json --dry-run
node skills/openclaw-browser-maintenance/scripts/browser_maintenance.mjs --config maintenance.json --force
```

```js
// in your dispatcher
import { isPaused } from "./browser_maintenance.mjs";
if (isPaused("state/browser-maintenance/pause.json")) return;
```

- Presets: `cache` (default, keeps logins) or `full` (also cookies and storage).
- Safe by construction: one run at a time (lock), interval gate, deferral on worker processes or a `busyCommand`, a stale pause is cleaned automatically, and clean paths are restricted to inside the profile.
- Needs Node 22+ and the `openclaw` CLI. No npm dependencies. Runs on macOS and Linux.
- Full instructions for your agent: [SKILL.md](skills/openclaw-browser-maintenance/SKILL.md). Install with `openclaw skills install @acidyards/openclaw-browser-maintenance`.

```bash
node --test tests/*.test.mjs   # 5 tests with a fake openclaw CLI
```

Extracted from a production paper-trading agent on a Mac mini, where 4-hourly maintenance runs keep a bookmaker-watching browser healthy.

## More OpenClaw tools

- [openclaw-telegram-triggers](https://github.com/acidyards/openclaw-telegram-triggers): run scripts on Telegram channel messages and slash commands with zero LLM tokens
- [openclaw-browser-maintenance](https://github.com/acidyards/openclaw-browser-maintenance): scheduled, job-safe restart and cleanup of the OpenClaw browser
- [openclaw-risk-governor](https://github.com/acidyards/openclaw-risk-governor): daily and weekly loss limits and a kill switch for trading and betting agents
- [openclaw-token-audit](https://github.com/acidyards/openclaw-token-audit): find what makes an idle agent spend tokens
- [openclaw-mac-mini-server](https://github.com/acidyards/openclaw-mac-mini-server): health check for a Mac that runs OpenClaw 24/7

## License

[MIT-0](LICENSE)
