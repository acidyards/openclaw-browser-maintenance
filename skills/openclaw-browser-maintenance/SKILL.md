---
name: openclaw-browser-maintenance
description: Keep the OpenClaw-managed browser healthy under 24/7 automation. On a schedule it pauses your job dispatcher, waits for running jobs, restarts the browser, clears caches (or the full profile) and always brings the browser back, even after a failure. Use it when browser automations get slow or flaky after days of uptime, or when a user asks for scheduled browser restarts.
version: 0.1.0
metadata:
  openclaw:
    emoji: "🧹"
    os: ["darwin", "linux"]
    requires:
      bins: ["node", "openclaw"]
    envVars:
      - name: OPENCLAW_BIN
        required: false
        description: Path to the openclaw CLI. launchd has a minimal PATH, so set an absolute path there.
      - name: BROWSER_MAINTENANCE_CONFIG
        required: false
        description: Path to maintenance.json when --config is not passed.
      - name: BROWSER_MAINTENANCE_INTERVAL_HOURS
        required: false
        description: Overrides intervalHours from the config.
      - name: BROWSER_MAINTENANCE_FORCE
        required: false
        description: Set to 1 to run now even if the interval has not passed.
    homepage: https://github.com/acidyards/openclaw-browser-maintenance
---

# OpenClaw browser maintenance

A Chrome profile that automation drives around the clock, through `openclaw browser` or CDP, slowly fills caches, service workers and storage. After a few days pages load slower, CDP calls time out and tabs hang. A restart fixes that, but a restart in the middle of a job breaks the job. This skill restarts the browser only at a safe moment.

## How it works

Each run of `scripts/browser_maintenance.mjs`:

1. Takes a lock. If another maintenance is running, it exits.
2. Exits with `NOT_DUE` unless `intervalHours` have passed since the last success, or `--force` is set.
3. Writes the **pause file**, so your dispatcher must stop starting new jobs while it exists.
4. Waits `pauseGraceMs`, then **defers** if any process matches `workerPatterns`, or if `busyCommand` exits with a non-zero code.
5. Runs `openclaw browser stop` and waits until no process uses `--user-data-dir=<profile>`.
6. Deletes the paths of the chosen preset inside the profile.
7. Runs `openclaw browser start` and waits for `cdpReady`.
8. **Always, in `finally`:** if the browser is down, it starts it again, removes the pause file and releases the lock.

The result is one JSON line on stdout, and the history goes to `state/browser-maintenance/events.jsonl`.

## Setup steps

1. Ask the user which processes are "jobs that use the browser", for example `my_worker.mjs`. They become `workerPatterns` (regexes matched against `ps` command lines). If jobs are tracked in files rather than processes, write a tiny `busyCommand` script that exits 0 when idle and 1 when busy.
2. Ask whether logins in the automation browser must survive. If they must, use preset `cache`, the default. If not, `full` also clears cookies and storage, which fixes more problems but logs the browser out of every site.
3. Create `maintenance.json`:

```json
{
  "openclawBin": "~/.nvm/versions/node/v22.22.0/bin/openclaw",
  "userDataDir": "~/.openclaw/browser/openclaw/user-data",
  "stateDir": "state/browser-maintenance",
  "pauseFile": "state/browser-maintenance/pause.json",
  "intervalHours": 6,
  "preset": "cache",
  "workerPatterns": ["my_worker\\.mjs"],
  "busyCommand": null
}
```

   `userDataDir` above is OpenClaw's default managed profile. For a named profile, also set `browserProfile`. You can replace the preset with an explicit `cleanPaths` list. The paths must be relative to the profile and must not contain `..`.

4. Make the dispatcher respect the pause:

```js
import { isPaused } from "./browser_maintenance.mjs";
if (isPaused("state/browser-maintenance/pause.json")) return; // do not start new jobs this tick
```

   `isPaused` treats the pause as stale and removes it if its owner process is gone and the file is older than 10 s. A crashed maintenance run therefore cannot block jobs forever.

5. Test it: `node browser_maintenance.mjs --config maintenance.json --dry-run` lists what would be deleted. Then run `--force` once while the user watches.
6. Schedule it as a step of the existing tick (launchd or systemd, every minute). It is a no-op until it is due. Do not use OpenClaw cron, because every cron run is an agent turn that costs tokens.

## Troubleshooting

- `BROWSER_PROCESSES_STILL_RUNNING`: Chrome did not exit within 20 s. Look for a second Chrome that uses the same profile.
- `BROWSER_RESTART_FAILED`: check `openclaw browser --json status` and the gateway log. The next tick tries again through `finally`.
- The run keeps deferring: a job is stuck. `state.json` lists the matching `active_workers`.
