import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { chmod, mkdir, mkdtemp, readFile, writeFile, access } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { isPaused, loadConfig, runMaintenance } from "../skills/openclaw-browser-maintenance/scripts/browser_maintenance.mjs";

const exists = (p) => access(p).then(() => true, () => false);

// Fake `openclaw browser ...` that keeps running state in a file.
async function fakeOpenClaw(dir, { failStart = false } = {}) {
  const stateFile = path.join(dir, "browser-state.json");
  await writeFile(stateFile, JSON.stringify({ running: true }));
  const bin = path.join(dir, "openclaw");
  await writeFile(
    bin,
    `#!/usr/bin/env node
const fs = require("fs"); const f = ${JSON.stringify(stateFile)};
const s = JSON.parse(fs.readFileSync(f, "utf8")); const a = process.argv.slice(2);
fs.appendFileSync(f + ".log", a.join(" ") + "\\n");
if (a.includes("status")) { console.log(JSON.stringify({ running: s.running, cdpReady: s.running })); process.exit(0); }
if (a.includes("stop")) { s.running = false; fs.writeFileSync(f, JSON.stringify(s)); process.exit(0); }
if (a.includes("start")) { if (${failStart}) process.exit(1); s.running = true; fs.writeFileSync(f, JSON.stringify(s)); process.exit(0); }
process.exit(2);
`,
  );
  await chmod(bin, 0o755);
  return { bin, stateFile };
}

async function setup(extra = {}, fake = {}) {
  const dir = await mkdtemp(path.join(os.tmpdir(), "bm-"));
  const { bin, stateFile } = await fakeOpenClaw(dir, fake);
  const profile = path.join(dir, "user-data");
  await mkdir(path.join(profile, "Default", "Cache"), { recursive: true });
  await writeFile(path.join(profile, "Default", "Cookies"), "c");
  const cfgFile = path.join(dir, "m.json");
  await writeFile(cfgFile, JSON.stringify({ openclawBin: bin, userDataDir: profile, stateDir: "state", pauseFile: "state/pause.json", intervalHours: 4, pauseGraceMs: 10, ...extra }));
  return { dir, profile, config: loadConfig(cfgFile), stateFile };
}

test("cache preset cleans caches, keeps cookies, restarts browser, removes pause", async () => {
  const { profile, config, stateFile } = await setup();
  const r = await runMaintenance(config);
  assert.equal(r.completed, true, JSON.stringify(r));
  assert.equal(await exists(path.join(profile, "Default", "Cache")), false);
  assert.equal(await exists(path.join(profile, "Default", "Cookies")), true);
  assert.equal(JSON.parse(await readFile(stateFile, "utf8")).running, true);
  assert.equal(await exists(config.pauseFile), false);
  assert.match(await readFile(stateFile + ".log", "utf8"), /stop[\s\S]*start/);
  const again = await runMaintenance(config);
  assert.equal(again.reason, "NOT_DUE");
});

test("defers while a worker process is running", async () => {
  const marker = `fake_worker_${process.pid}`;
  const worker = spawn(process.execPath, ["-e", "setTimeout(()=>{}, 10000)", marker], { stdio: "ignore" });
  try {
    const { profile, config } = await setup({ workerPatterns: [marker] });
    const r = await runMaintenance(config);
    assert.equal(r.deferred, true);
    assert.equal(await exists(path.join(profile, "Default", "Cache")), true, "nothing deleted");
    assert.equal(await exists(config.pauseFile), false, "pause released");
  } finally {
    worker.kill();
  }
});

test("failed restart is reported and retried in finally", async () => {
  const { config, stateFile } = await setup({}, { failStart: true });
  const r = await runMaintenance(config, { force: true });
  assert.equal(r.ok, false);
  assert.match(r.error, /BROWSER_RESTART_FAILED/);
  const calls = (await readFile(stateFile + ".log", "utf8")).split("\n").filter((l) => l.includes("start")).length;
  assert.ok(calls >= 2, "start retried in finally");
  assert.equal(await exists(config.pauseFile), false);
});

test("isPaused: live owner pauses, dead owner + old file is cleaned", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "bm-"));
  const f = path.join(dir, "pause.json");
  await writeFile(f, JSON.stringify({ pid: process.pid }));
  assert.equal(isPaused(f), true);
  await writeFile(f, JSON.stringify({ pid: 999999 }));
  assert.equal(isPaused(f, 0), false);
  assert.equal(await exists(f), false);
});

test("rejects clean paths outside the profile", async () => {
  await assert.rejects(setup({ cleanPaths: ["../../etc"] }), /relative to the profile/);
});
