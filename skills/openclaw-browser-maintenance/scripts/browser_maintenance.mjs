#!/usr/bin/env node
// Scheduled restart + cleanup of the OpenClaw-managed browser, safe for
// long-running automations that drive it (scrapers, page observers, paper traders).
//
// Why: a Chrome profile used 24/7 by automation slowly fills caches, service
// workers and storage, and the CDP connection gets sluggish or flaky after days.
// Restarting it at a quiet moment fixes that, but restarting it under a running
// job breaks the job. This script:
//   1. takes a lock (one maintenance at a time) and returns early if not due yet;
//   2. writes a PAUSE FILE so your dispatcher stops starting new jobs;
//   3. waits a moment, then DEFERS if any worker process or busy check is active;
//   4. stops the browser via `openclaw browser stop` and waits until no Chrome
//      process uses the profile;
//   5. deletes the configured profile paths (preset "cache" or "full");
//   6. starts the browser again and waits for CDP to be ready;
//   7. ALWAYS (finally) tries to bring the browser back and removes the pause file.
//
// Usage: node browser_maintenance.mjs [--config maintenance.json] [--force] [--dry-run]
// Run it every tick; it does nothing until `intervalHours` have passed since the last success.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { pathToFileURL } from "node:url";

// "cache": safe, keeps logins. "full": also cookies and storage, so sites log you out.
export const PRESETS = {
  cache: [
    "Default/Cache", "Default/Code Cache", "Default/GPUCache", "Default/DawnCache", "Default/GrShaderCache",
    "Default/GraphiteDawnCache", "Default/Service Worker/CacheStorage", "Default/Service Worker/ScriptCache",
    "GPUPersistentCache", "GraphiteDawnCache", "ShaderCache",
  ],
  full: [
    "Default/History", "Default/History-journal", "Default/History-wal", "Default/History-shm",
    "Default/Cookies", "Default/Cookies-journal", "Default/Network/Cookies", "Default/Network/Cookies-journal",
    "Default/Cache", "Default/Code Cache", "Default/GPUCache", "Default/DawnCache", "Default/GrShaderCache", "Default/GraphiteDawnCache",
    "Default/Service Worker", "Default/Local Storage", "Default/Session Storage", "Default/IndexedDB", "Default/Storage",
    "Default/WebStorage", "Default/Shared Dictionary", "Default/QuotaManager", "Default/QuotaManager-journal",
    "Default/Network Persistent State", "Default/Network Action Predictor", "Default/Network Action Predictor-journal",
    "Default/Visited Links", "Default/Top Sites", "Default/Top Sites-journal", "Default/Shortcuts", "Default/Shortcuts-journal",
    "Default/Favicons", "Default/Favicons-journal", "GPUPersistentCache", "GraphiteDawnCache",
  ],
};

const expand = (p) => (p === "~" ? os.homedir() : p?.startsWith("~/") ? path.join(os.homedir(), p.slice(2)) : p);

export function loadConfig(file) {
  const raw = file ? JSON.parse(fs.readFileSync(file, "utf8")) : {};
  const base = file ? path.dirname(path.resolve(file)) : process.cwd();
  const abs = (p, fallback) => {
    const v = expand(p ?? fallback);
    return path.isAbsolute(v) ? v : path.resolve(base, v);
  };
  const cleanPaths = Array.isArray(raw.cleanPaths) ? raw.cleanPaths : PRESETS[raw.preset ?? "cache"];
  if (!cleanPaths) throw new Error(`unknown preset ${raw.preset}`);
  for (const rel of cleanPaths) {
    if (path.isAbsolute(rel) || rel.split(/[\\/]/).includes("..")) throw new Error(`cleanPaths must be relative to the profile: ${rel}`);
  }
  return {
    openclawBin: expand(raw.openclawBin ?? process.env.OPENCLAW_BIN ?? "openclaw"),
    browserProfile: raw.browserProfile ?? null, // OpenClaw --browser-profile name, if not the default
    userDataDir: abs(raw.userDataDir, "~/.openclaw/browser/openclaw/user-data"),
    stateDir: abs(raw.stateDir, "state/browser-maintenance"),
    pauseFile: abs(raw.pauseFile, "state/browser-maintenance/pause.json"),
    intervalHours: Number(process.env.BROWSER_MAINTENANCE_INTERVAL_HOURS ?? raw.intervalHours ?? 6),
    pauseGraceMs: Number(raw.pauseGraceMs ?? 1500),
    workerPatterns: (raw.workerPatterns ?? []).map((p) => new RegExp(p)),
    busyCommand: Array.isArray(raw.busyCommand) && raw.busyCommand.length ? raw.busyCommand : null,
    cleanPaths,
  };
}

const nowIso = () => new Date().toISOString();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return null;
  }
}

function writeAtomic(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`);
  fs.renameSync(tmp, file);
}

function processLines() {
  const r = spawnSync("ps", ["ax", "-o", "pid=,command="], { encoding: "utf8", maxBuffer: 16 * 1024 * 1024 });
  return (r.stdout || "").split("\n").map((l) => l.trim()).filter(Boolean);
}

function openclaw(config, args, timeout = 30_000) {
  const full = ["browser", ...(config.browserProfile ? ["--browser-profile", config.browserProfile] : []), ...args];
  return spawnSync(config.openclawBin, full, { encoding: "utf8", timeout, maxBuffer: 16 * 1024 * 1024 });
}

function browserStatus(config) {
  const r = openclaw(config, ["--json", "status"], 15_000);
  if (r.status !== 0) return null;
  try {
    return JSON.parse(r.stdout.slice(r.stdout.indexOf("{")));
  } catch {
    return null;
  }
}

async function waitFor(predicate, timeoutMs, intervalMs = 500) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return true;
    await sleep(intervalMs);
  }
  return predicate();
}

async function ensureBrowserRunning(config) {
  const status = browserStatus(config);
  if (status?.running && status?.cdpReady) return { ok: true, status };
  const start = openclaw(config, ["start"], 30_000);
  let ready = null;
  const ok = await waitFor(() => {
    ready = browserStatus(config);
    return Boolean(ready?.running && ready?.cdpReady);
  }, 20_000);
  return { ok, status: ready, start_status: start.status, start_stderr: start.stderr?.trim() || null };
}

/** Helper for your dispatcher: is maintenance holding the pause right now? */
export function isPaused(pauseFile, staleMs = 10_000) {
  if (!fs.existsSync(pauseFile)) return false;
  const pause = readJson(pauseFile);
  if (pause?.pid) {
    try {
      process.kill(Number(pause.pid), 0);
      return true; // owner alive
    } catch {
      // owner gone: stale unless very fresh
    }
  }
  const age = Date.now() - (fs.statSync(pauseFile, { throwIfNoEntry: false })?.mtimeMs ?? 0);
  if (age < staleMs) return true;
  fs.rmSync(pauseFile, { force: true });
  return false;
}

export async function runMaintenance(config, { force = false, dryRun = false } = {}) {
  const stateFile = path.join(config.stateDir, "state.json");
  const logFile = path.join(config.stateDir, "events.jsonl");
  const lockDir = path.join(config.stateDir, "lock");
  const log = (entry) => {
    fs.mkdirSync(config.stateDir, { recursive: true });
    fs.appendFileSync(logFile, `${JSON.stringify({ at: nowIso(), ...entry })}\n`);
  };

  fs.mkdirSync(config.stateDir, { recursive: true });
  try {
    fs.mkdirSync(lockDir);
  } catch (error) {
    if (error.code !== "EEXIST") throw error;
    const owner = readJson(path.join(lockDir, "owner.json"));
    let alive = false;
    try {
      if (owner?.pid) {
        process.kill(owner.pid, 0);
        alive = true;
      }
    } catch {
      // dead owner
    }
    if (alive) return { ok: true, started: false, reason: "ALREADY_RUNNING" };
    fs.rmSync(lockDir, { recursive: true, force: true });
    fs.mkdirSync(lockDir);
  }
  writeAtomic(path.join(lockDir, "owner.json"), { pid: process.pid, started_at: nowIso() });

  let ownsPause = false;
  let stopped = false;
  try {
    const previous = readJson(stateFile) ?? {};
    const lastSuccess = Date.parse(previous.last_success_at ?? "");
    const nextDue = Number.isFinite(lastSuccess) ? lastSuccess + config.intervalHours * 3_600_000 : 0;
    if (!force && Date.now() < nextDue) return { ok: true, started: false, reason: "NOT_DUE", next_due_at: new Date(nextDue).toISOString() };

    writeAtomic(config.pauseFile, { reason: "BROWSER_MAINTENANCE", pid: process.pid, started_at: nowIso() });
    ownsPause = true;
    await sleep(config.pauseGraceMs); // let a dispatcher that is mid-tick see the pause

    const workers = config.workerPatterns.length
      ? processLines().filter((l) => Number(l.split(/\s+/, 1)[0]) !== process.pid && config.workerPatterns.some((re) => re.test(l)))
      : [];
    let busy = false;
    if (config.busyCommand) {
      const r = spawnSync(config.busyCommand[0], config.busyCommand.slice(1), { encoding: "utf8", timeout: 30_000 });
      busy = r.status !== 0; // convention: exit 0 = idle, anything else = busy
    }
    if (workers.length || busy) {
      const deferred = { ...previous, last_deferred_at: nowIso(), deferred_reason: busy ? "BUSY_COMMAND" : "ACTIVE_WORKERS", active_workers: workers };
      writeAtomic(stateFile, deferred);
      log({ event: "DEFERRED", ...deferred });
      return { ok: true, started: false, deferred: true, reason: deferred.deferred_reason, active_workers: workers };
    }

    if (dryRun) return { ok: true, started: false, dry_run: true, would_delete: config.cleanPaths.filter((rel) => fs.existsSync(path.join(config.userDataDir, rel))) };

    if (browserStatus(config)?.running) {
      const stop = openclaw(config, ["stop"], 30_000);
      stopped = true;
      if (stop.status !== 0) throw new Error(`BROWSER_STOP_FAILED: ${stop.stderr?.trim() || stop.status}`);
    }
    const marker = `--user-data-dir=${config.userDataDir}`;
    const gone = await waitFor(() => processLines().every((l) => !l.includes(marker)), 20_000);
    if (!gone) throw new Error("BROWSER_PROCESSES_STILL_RUNNING");

    const deleted = [];
    const errors = [];
    for (const rel of config.cleanPaths) {
      const target = path.join(config.userDataDir, rel);
      if (!fs.existsSync(target)) continue;
      try {
        fs.rmSync(target, { recursive: true, force: true });
        deleted.push(rel);
      } catch (error) {
        errors.push({ path: rel, error: error.message });
      }
    }
    if (errors.length) throw new Error(`CLEANUP_PARTIAL_FAILURE: ${JSON.stringify(errors)}`);

    const restart = await ensureBrowserRunning(config);
    stopped = false;
    if (!restart.ok) throw new Error("BROWSER_RESTART_FAILED");

    const success = { last_success_at: nowIso(), interval_hours: config.intervalHours, forced: force, deleted_paths: deleted };
    writeAtomic(stateFile, success);
    log({ event: "COMPLETED", ...success });
    return { ok: true, completed: true, ...success };
  } catch (error) {
    const failure = { ...(readJson(stateFile) ?? {}), last_failure_at: nowIso(), last_error: error.message };
    writeAtomic(stateFile, failure);
    log({ event: "FAILED", error: error.message });
    return { ok: false, completed: false, error: error.message };
  } finally {
    // Whatever happened, try to leave a running browser and no pause behind.
    if (!dryRun && (stopped || (ownsPause && !browserStatus(config)?.running))) await ensureBrowserRunning(config);
    if (ownsPause) fs.rmSync(config.pauseFile, { force: true });
    fs.rmSync(lockDir, { recursive: true, force: true });
  }
}

async function main() {
  const args = process.argv.slice(2);
  const i = args.indexOf("--config");
  const config = loadConfig(i >= 0 ? args[i + 1] : process.env.BROWSER_MAINTENANCE_CONFIG);
  const force = args.includes("--force") || process.env.BROWSER_MAINTENANCE_FORCE === "1";
  const result = await runMaintenance(config, { force, dryRun: args.includes("--dry-run") });
  console.log(JSON.stringify({ at: nowIso(), step: "browser_maintenance", ...result }));
  if (!result.ok) process.exitCode = 1;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) await main();
