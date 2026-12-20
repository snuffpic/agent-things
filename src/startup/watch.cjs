'use strict';
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const readline = require('node:readline');
const { execFile, spawn } = require('node:child_process');
const { promisify } = require('node:util');
const { CDP_PORT } = require('../cdp.cjs');
const { StartupController } = require('./controller.cjs');

const run = promisify(execFile);
const CODEX_BUNDLE_ID = 'com.openai.codex';
// Newer ChatGPT.app (com.openai.codex) reveals a startupScreen window while
// runMainAppStartup() is still awaiting app-server / SQLite initialization.
// Terminating during that window disposes the RPC stub and triggers a modal
// "ChatGPT failed to start" dialog. Wait for its startup-complete log marker
// (or a conservative fallback settle window if the log file is unavailable).
const CODEX_FALLBACK_SETTLE_MS = 7000;
const CODEX_LOG_READ_WINDOW = 65536;
const CODEX_READY_MARKERS = [
  'Host startup critical-path phases completed',
  'IAB_LIFECYCLE registered browser sidebar window',
  '[startup][renderer] app routes mounted',
];
const CODEX_FAILED_MARKER = 'Desktop bootstrap failed to start the main app';

function utcDateDir(baseDir, timestampMs) {
  const date = new Date(timestampMs);
  const year = String(date.getUTCFullYear());
  const month = String(date.getUTCMonth() + 1).padStart(2, '0');
  const day = String(date.getUTCDate()).padStart(2, '0');
  return path.join(baseDir, year, month, day);
}

function readLogSlice(filePath, size) {
  const fd = fs.openSync(filePath, 'r');
  try {
    if (size <= CODEX_LOG_READ_WINDOW * 2) {
      const buffer = Buffer.alloc(size);
      const bytesRead = fs.readSync(fd, buffer, 0, size, 0);
      return buffer.toString('utf8', 0, bytesRead);
    }
    const head = Buffer.alloc(CODEX_LOG_READ_WINDOW);
    const tail = Buffer.alloc(CODEX_LOG_READ_WINDOW);
    const headBytes = fs.readSync(fd, head, 0, CODEX_LOG_READ_WINDOW, 0);
    const tailBytes = fs.readSync(fd, tail, 0, CODEX_LOG_READ_WINDOW, size - CODEX_LOG_READ_WINDOW);
    return `${head.toString('utf8', 0, headBytes)}\n${tail.toString('utf8', 0, tailBytes)}`;
  } finally {
    fs.closeSync(fd);
  }
}

function inspectCodexStartup(app, { logsDir, now = Date.now(), fallbackSettleMs = CODEX_FALLBACK_SETTLE_MS } = {}) {
  if (!logsDir || !app || !app.argumentsKnown || app.debugPort !== null || !app.finishedLaunching || !(app.windows > 0)) {
    return null;
  }
  if (!Number.isFinite(app.launchedAt) || app.launchedAt <= 0) return null;
  const ageMs = now - app.launchedAt;

  const dirs = new Set([utcDateDir(logsDir, app.launchedAt), utcDateDir(logsDir, now)]);
  const pidToken = `-${app.pid}-`;
  const minMtimeMs = app.launchedAt - 5000;
  const matches = [];
  for (const dir of dirs) {
    let entries;
    try {
      entries = fs.readdirSync(dir);
    } catch {
      continue;
    }
    for (const name of entries) {
      if (!name.startsWith('codex-desktop-') || !name.endsWith('.log') || !name.includes(pidToken)) continue;
      const fullPath = path.join(dir, name);
      let stat;
      try {
        stat = fs.statSync(fullPath);
      } catch {
        continue;
      }
      if (!stat.isFile() || stat.size === 0 || stat.mtimeMs < minMtimeMs) continue;
      matches.push({ fullPath, size: stat.size, mtimeMs: stat.mtimeMs });
    }
  }

  if (matches.length === 0) {
    return { startupReady: ageMs >= fallbackSettleMs };
  }

  let sawFailure = false;
  for (const file of matches) {
    let content;
    try {
      content = readLogSlice(file.fullPath, file.size);
    } catch {
      continue;
    }
    if (CODEX_READY_MARKERS.some(marker => content.includes(marker))) {
      return { startupReady: true };
    }
    if (content.includes(CODEX_FAILED_MARKER)) {
      sawFailure = true;
    }
  }
  if (sawFailure) return { startupReady: false, startupFailed: true };
  return { startupReady: false };
}

async function resolveCodexLogsDir(appPath, explicitDir) {
  if (explicitDir) return explicitDir;
  if (!appPath) return null;
  const plistPath = path.join(appPath, 'Contents', 'Info.plist');
  if (!fs.existsSync(plistPath)) return null;
  try {
    const { stdout } = await run('/usr/bin/plutil', ['-extract', 'CFBundleIdentifier', 'raw', '-o', '-', plistPath], {
      timeout: 3000, maxBuffer: 4096
    });
    if (stdout.trim() === CODEX_BUNDLE_ID) {
      return path.join(os.homedir(), 'Library', 'Logs', CODEX_BUNDLE_ID);
    }
  } catch { /* Non-macOS or unreadable bundle plist: skip Codex log probe. */ }
  return null;
}

function portInUse(port = CDP_PORT) {
  return new Promise(resolve => {
    const socket = net.createConnection({ host: '127.0.0.1', port });
    const done = value => {
      socket.destroy();
      resolve(value);
    };
    socket.once('connect', () => done(true));
    socket.once('error', error => done(error.code !== 'ECONNREFUSED'));
    socket.setTimeout(350, () => done(true));
  });
}

function readState(file) {
  try {
    const state = JSON.parse(fs.readFileSync(file, 'utf8'));
    return Number.isFinite(state.lastAttemptAt ?? 0) ? state : {};
  } catch (error) {
    if (error.code === 'ENOENT') return {};
    throw error;
  }
}

function startWatcher({ root, settings, log, onLaunch = () => {} }) {
  const bridgePath = settings.bridgePath || path.join(root, 'bridge');
  const stateFile = settings.stateFile || path.join(root, 'state.json');
  const cdpPort = Number.isInteger(settings.port) && settings.port > 0 ? settings.port : CDP_PORT;
  const abort = new AbortController();
  let state = readState(stateFile);

  const native = async (action, ...args) => {
    const { stdout } = await run(bridgePath, [action, settings.app, ...args.map(String)], {
      timeout: 35000, maxBuffer: 65536, signal: abort.signal
    });
    return JSON.parse(stdout);
  };

  const codexLogsDirPromise = resolveCodexLogsDir(settings.app, settings.startupLogsDir);

  // The keyboard idle clock is system-wide. Only discount work in other
  // apps when we observed this launch and its entire activation history.
  let launch = null;
  const adapter = {
    async snapshot() {
      const data = await native('snapshot');
      const logsDir = await codexLogsDirPromise;
      adapter.codex = Boolean(logsDir);
      if (!logsDir || !Array.isArray(data.apps)) return data;
      const now = Date.now();
      return {
        ...data,
        apps: data.apps.map(app => {
          if (launch && launch.pid === app.pid && launch.time >= app.launchedAt) {
            app.activationAt = launch.activationAt;
          }
          const readiness = inspectCodexStartup(app, { logsDir, now });
          return readiness ? { ...app, ...readiness } : app;
        })
      };
    },
    quit: (app, stamp) => native('quit', app.pid, app.key, stamp),
    launch: () => native('launch', cdpPort),
    show: (app, stamp, frontmost) => native('show', app.pid, app.key, stamp, frontmost),
    portInUse: () => portInUse(cdpPort),
    async record(event, details = {}) {
      const { lastAttemptAt, attemptPid, attemptInputStamp, pendingHandoff } = state;
      state = { lastAttemptAt, attemptPid, attemptInputStamp, pendingHandoff, ...details, event, updatedAt: Date.now() };
      const temp = `${stateFile}.tmp`;
      fs.writeFileSync(temp, `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600 });
      fs.renameSync(temp, stateFile);
      log(`startup: ${event} ${JSON.stringify(state)}`);
    }
  };

  const controller = new StartupController(adapter, {
    lastAttemptAt: state.event === 'reopened' ? 0 : state.lastAttemptAt || 0,
    attemptPid: state.attemptPid,
    attemptInputStamp: state.attemptInputStamp,
    pendingHandoff: state.pendingHandoff,
    allowClientRestart: settings.allowClientRestart,
    ...(Number.isFinite(settings.windowSettleMs) ? { windowSettleMs: settings.windowSettleMs } : {})
  });

  let stopped = false;
  let queued = false;
  let pumping = false;
  let pendingTimer;

  async function pump() {
    queued = true;
    if (pumping || stopped) return;
    pumping = true;
    clearTimeout(pendingTimer);
    try {
      while (queued && !stopped) {
        queued = false;
        await controller.tick();
      }
    } finally {
      pumping = false;
      // Accepted quits are resumed by native termination/launch notifications.
      // They may remain pending for minutes; avoid spawning a snapshot each second.
      if (controller.pendingLaunch && !controller.pendingHandoff && !stopped) pendingTimer = setTimeout(pump, 300);
    }
  }

  // NSWorkspace notifications, so nothing spawns native processes while Codex is idle.
  const observer = spawn(bridgePath, ['watch', settings.app], { stdio: ['ignore', 'pipe', 'ignore'] });
  const lines = readline.createInterface({ input: observer.stdout });
  lines.on('line', line => {
    try {
      const { event, pid } = JSON.parse(line);
      if (event === 'NSWorkspaceDidLaunchApplicationNotification') {
        launch = { pid, time: Date.now(), activationAt: null };
        onLaunch();
      } else if (event === 'NSWorkspaceDidActivateApplicationNotification' && launch && launch.pid === pid) {
        launch.activationAt ??= Date.now();
      }
    } catch { /* Ignore incomplete native notifications. */ }
    pump();
  });

  const stop = () => {
    if (stopped) return;
    stopped = true;
    controller.stop();
    clearTimeout(pendingTimer);
    abort.abort();
    observer.kill('SIGTERM');
  };

  // launchd restarts the whole agent, and the fresh baseline keeps that restart harmless.
  const exited = new Promise(resolve => {
    observer.once('error', resolve);
    observer.once('exit', resolve);
  }).then(() => {
    if (!stopped) throw new Error('bridge watcher exited');
  });

  return { stop, exited };
}

module.exports = { CODEX_FALLBACK_SETTLE_MS, inspectCodexStartup, portInUse, readState, startWatcher };
