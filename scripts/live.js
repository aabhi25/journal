'use strict';

/**
 * Run the app and keep it up to date with GitHub automatically.
 *
 *   npm run live
 *
 * Every 15 seconds it checks GitHub for new changes. When there are some, it
 * downloads them, installs any new packages, restarts the app, and open
 * browser tabs refresh on their own. Press Ctrl+C to stop.
 */
const { spawn, execFileSync } = require('child_process');
const path = require('path');
const fs = require('fs');

const ROOT = path.join(__dirname, '..');
const PORT = Number(process.env.PORT) || 3000;
const URL = `http://localhost:${PORT}`;
const CHECK_EVERY_MS = Number(process.env.LIVE_CHECK_SECONDS || 15) * 1000;

const git = (...args) => execFileSync('git', args, { cwd: ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const time = () => new Date().toLocaleTimeString();
const log = (msg) => console.log(`[${time()}] ${msg}`);

let server = null;
let stopping = false;

function startServer() {
  const child = spawn(process.execPath, ['server.js'], {
    cwd: ROOT,
    env: { ...process.env, LIVE_RELOAD: '1', PORT: String(PORT) },
    stdio: 'inherit',
  });
  child.on('exit', (code, signal) => {
    if (stopping || child.restarting) return;
    log(`The app stopped (${signal || `exit code ${code}`}). It will start again with the next update.`);
  });
  server = child;
}

function restartServer() {
  return new Promise((resolve) => {
    if (!server || server.exitCode !== null) { startServer(); return resolve(); }
    server.restarting = true;
    server.once('exit', () => { startServer(); resolve(); });
    server.kill('SIGTERM');
  });
}

function npmInstall() {
  log('New packages needed. Installing…');
  execFileSync(process.platform === 'win32' ? 'npm.cmd' : 'npm', ['install', '--no-audit', '--no-fund'], { cwd: ROOT, stdio: 'inherit' });
}

let checking = false;
let warnedFor = null; // only explain a blocked update once per new GitHub version
async function checkForUpdates() {
  if (checking || stopping) return;
  checking = true;
  try {
    const branch = git('rev-parse', '--abbrev-ref', 'HEAD');
    git('fetch', '--quiet', 'origin', branch);
    const local = git('rev-parse', 'HEAD');
    const remote = git('rev-parse', `origin/${branch}`);
    if (local === remote) return;
    if (git('merge-base', local, remote) !== local) {
      if (warnedFor !== remote) log(`Your copy has its own commits that aren't on GitHub, so it can't update automatically. Run "git status" to see them.`);
      warnedFor = remote;
      return;
    }
    const changed = git('diff', '--name-only', local, remote).split('\n');
    const subjects = git('log', '--format=%s', `${local}..${remote}`).split('\n');
    try {
      git('merge', '--ff-only', '--quiet', remote);
    } catch (e) {
      if (warnedFor !== remote) {
        const files = git('diff', '--name-only', 'HEAD').split('\n').filter(Boolean);
        log(`A new update is waiting, but files in this folder were edited here: ${files.join(', ') || '(see git status)'}`);
        log('Undo those edits (or run "git stash") and the update will apply on its own.');
      }
      warnedFor = remote;
      return;
    }
    warnedFor = null;
    log(`Updated: ${subjects.slice(0, 3).join(' · ')}${subjects.length > 3 ? ` (+${subjects.length - 3} more)` : ''}`);
    if (changed.some((f) => f === 'package.json' || f === 'package-lock.json')) npmInstall();
    log('Restarting the app…');
    await restartServer();
  } catch (e) {
    // Usually no internet for a moment; just try again next time.
    const msg = String(e.stderr || e.message).trim().split('\n')[0];
    if (!/Could not resolve host|unable to access|Connection|timed out/i.test(msg)) log(`Update check failed: ${msg}`);
  } finally {
    checking = false;
  }
}

function openBrowser() {
  const cmd = process.platform === 'darwin' ? 'open' : process.platform === 'win32' ? 'cmd' : 'xdg-open';
  const args = process.platform === 'win32' ? ['/c', 'start', '', URL] : [URL];
  try { spawn(cmd, args, { stdio: 'ignore', detached: true }).unref(); } catch (e) { /* no browser available */ }
}

function stop() {
  if (stopping) return;
  stopping = true;
  log('Stopping…');
  if (server && server.exitCode === null) {
    server.once('exit', () => process.exit(0));
    server.kill('SIGTERM');
    setTimeout(() => process.exit(0), 3000).unref();
  } else process.exit(0);
}
process.on('SIGINT', stop);
process.on('SIGTERM', stop);

(async () => {
  if (!fs.existsSync(path.join(ROOT, '.git'))) {
    console.error('This folder is not a git copy of the project, so it cannot update itself. Download it with "git clone" instead.');
    process.exit(1);
  }
  log('Checking GitHub for updates…');
  await checkForUpdates();
  if (!server) startServer();
  log(`Live mode is on. Open ${URL} . New changes on GitHub appear automatically within ~${CHECK_EVERY_MS / 1000}s. Press Ctrl+C to stop.`);
  if (process.env.LIVE_NO_BROWSER !== '1') setTimeout(openBrowser, 1500);
  setInterval(checkForUpdates, CHECK_EVERY_MS);
})();
