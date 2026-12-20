'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { CODEX_FALLBACK_SETTLE_MS, inspectCodexStartup, startWatcher } = require('../src/startup/watch.cjs');
test('native application launch wakes the scanner without restarting an existing client', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'startup-wake-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const bridge = path.join(root, 'bridge');
  fs.writeFileSync(bridge, `#!${process.execPath}\nif(process.argv[2]==='watch'){console.log(JSON.stringify({event:'NSWorkspaceDidLaunchApplicationNotification',pid:123}));setInterval(()=>{},1000)}else{console.log(JSON.stringify({apps:[],inputStamp:0,inputIdleMs:0}))}\n`, { mode: 0o700 });
  let wake, wakeCount = 0;
  const awakened = new Promise(resolve => { wake = resolve; });
  const watcher = startWatcher({ root, settings: { app: '/fixture.app', allowClientRestart: false }, log: () => {}, onLaunch: () => { wakeCount++; wake(); } });
  t.after(() => watcher.stop());
  await Promise.race([awakened, new Promise((_, reject) => { const timeout = setTimeout(() => reject(new Error('Launch did not wake scanner')), 3000); timeout.unref(); })]);
  watcher.stop();
  await watcher.exited;
  assert.equal(wakeCount, 1);
});

test('the watcher resumes a persisted accepted quit when its process later exits', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'startup-late-exit-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const old = { key: 'old-process', pid: 42, launchedAt: Date.now() - 60000 };
  fs.writeFileSync(path.join(root, 'state.json'), JSON.stringify({
    lastAttemptAt: Date.now() - 60000,
    pendingHandoff: { app: old, inputStamp: 7, expiresAt: Date.now() - 60000 },
  }));
  fs.writeFileSync(path.join(root, 'apps.json'), JSON.stringify([old]));
  const bridge = path.join(root, 'bridge');
  fs.writeFileSync(bridge, `#!${process.execPath}
const fs = require('node:fs'), path = require('node:path');
const root = __dirname, file = path.join(root, 'apps.json');
const mode = process.argv[2];
const emit = data => console.log(JSON.stringify(data));
if (mode === 'watch') {
  emit({event:'NSWorkspaceDidLaunchApplicationNotification'});
  setTimeout(() => {
    fs.writeFileSync(file, '[]');
    emit({event:'NSWorkspaceDidTerminateApplicationNotification'});
  }, 150);
  setInterval(() => {}, 1000);
} else if (mode === 'snapshot') {
  emit({apps:JSON.parse(fs.readFileSync(file)),inputStamp:7,inputIdleMs:0,frontmostPid:1});
} else if (mode === 'launch') {
  fs.writeFileSync(path.join(root, 'launched'), 'once');
  emit({launched:true,key:'debug-process',pid:43});
} else if (mode === 'show') {
  emit({shown:false});
} else {
  throw Error('Unexpected bridge operation: ' + mode);
}
`, { mode: 0o700 });
  let complete;
  const recovered = new Promise(resolve => { complete = resolve; });
  const watcher = startWatcher({ root, settings: { app: '/fixture.app', allowClientRestart: true },
    log: message => { if (message.startsWith('startup: reopened ')) complete(); } });
  t.after(() => watcher.stop());
  await Promise.race([recovered, new Promise((_, reject) => {
    const timer = setTimeout(() => reject(new Error('Pending handoff was not recovered')), 3000);
    timer.unref();
  })]);
  watcher.stop();
  await watcher.exited;
  const state = JSON.parse(fs.readFileSync(path.join(root, 'state.json')));
  assert.equal(state.event, 'reopened');
  assert.equal(state.pendingHandoff, null);
  assert.equal(state.lastAttemptAt, 0);
  assert.equal(fs.readFileSync(path.join(root, 'launched'), 'utf8'), 'once');
});

test('custom bridgePath, stateFile and port pass through for secondary clients such as Antigravity', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'startup-custom-root-'));
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'startup-custom-state-'));
  t.after(() => {
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(stateDir, { recursive: true, force: true });
  });
  const old = { key: 'agy-old', pid: 52, launchedAt: Date.now() - 60000 };
  const stateFile = path.join(stateDir, 'startup-state.json');
  fs.writeFileSync(stateFile, JSON.stringify({
    lastAttemptAt: Date.now() - 60000,
    pendingHandoff: { app: old, inputStamp: 9, expiresAt: Date.now() - 60000 },
  }));
  fs.writeFileSync(path.join(root, 'apps.json'), JSON.stringify([old]));
  const bridge = path.join(root, 'custom-bridge');
  fs.writeFileSync(bridge, `#!${process.execPath}
const fs = require('node:fs'), path = require('node:path');
const root = __dirname, file = path.join(root, 'apps.json');
const mode = process.argv[2];
const emit = data => console.log(JSON.stringify(data));
if (mode === 'watch') {
  emit({ event: 'NSWorkspaceDidLaunchApplicationNotification' });
  setTimeout(() => {
    fs.writeFileSync(file, '[]');
    emit({ event: 'NSWorkspaceDidTerminateApplicationNotification' });
  }, 150);
  setInterval(() => {}, 1000);
} else if (mode === 'snapshot') {
  emit({ apps: JSON.parse(fs.readFileSync(file)), inputStamp: 9, inputIdleMs: 0, frontmostPid: 1 });
} else if (mode === 'launch') {
  fs.writeFileSync(path.join(root, 'launch-args.json'), JSON.stringify(process.argv.slice(3)));
  emit({ launched: true, key: 'agy-debug', pid: 53 });
} else if (mode === 'show') {
  emit({ shown: false });
} else {
  throw Error('Unexpected bridge operation: ' + mode);
}
`, { mode: 0o700 });
  let complete;
  const recovered = new Promise(resolve => { complete = resolve; });
  const watcher = startWatcher({
    root,
    settings: {
      app: '/Applications/Antigravity.app',
      port: 29222,
      allowClientRestart: true,
      bridgePath: bridge,
      stateFile,
    },
    log: message => { if (message.startsWith('startup: reopened ')) complete(); },
  });
  t.after(() => watcher.stop());
  await Promise.race([recovered, new Promise((_, reject) => {
    const timer = setTimeout(() => reject(new Error('Custom watcher handoff did not finish')), 3000);
    timer.unref();
  })]);
  watcher.stop();
  await watcher.exited;
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(root, 'launch-args.json'), 'utf8')), ['/Applications/Antigravity.app', '29222']);
  const state = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
  assert.equal(state.event, 'reopened');
  assert.equal(fs.existsSync(path.join(root, 'state.json')), false);
});

test('inspectCodexStartup tracks ChatGPT startup log completion, failure, stale PIDs and fallback', t => {
  const logsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-startup-logs-'));
  t.after(() => fs.rmSync(logsDir, { recursive: true, force: true }));
  const launchedAt = Date.UTC(2026, 11, 1, 23, 59, 58);
  const nextDayNow = Date.UTC(2026, 11, 2, 0, 0, 2);
  const candidate = {
    pid: 12215, key: `12215:${launchedAt}`, launchedAt,
    finishedLaunching: true, windows: 1, argumentsKnown: true, debugPort: null,
  };

  // Already has debug port or no window -> probe stays out of the way.
  assert.equal(inspectCodexStartup({ ...candidate, debugPort: 39222 }, { logsDir, now: nextDayNow }), null);
  assert.equal(inspectCodexStartup({ ...candidate, windows: 0 }, { logsDir, now: nextDayNow }), null);

  // Without any log file yet: hold until conservative fallback window elapses, then allow.
  assert.deepEqual(inspectCodexStartup(candidate, { logsDir, now: launchedAt + 2000 }), { startupReady: false });
  assert.deepEqual(inspectCodexStartup(candidate, { logsDir, now: launchedAt + CODEX_FALLBACK_SETTLE_MS }), { startupReady: true });

  // Stale log from an earlier process that reused the same PID must be ignored.
  const staleDir = path.join(logsDir, '2026', '12', '01');
  fs.mkdirSync(staleDir, { recursive: true });
  const staleLog = path.join(staleDir, 'codex-desktop-old-12215-t0-i1-100000-0.log');
  fs.writeFileSync(staleLog, '2026-12-01T10:00:05.000Z info [startup] Host startup critical-path phases completed\n');
  const staleTime = new Date(launchedAt - 60000);
  fs.utimesSync(staleLog, staleTime, staleTime);
  assert.deepEqual(inspectCodexStartup(candidate, { logsDir, now: launchedAt + 2000 }), { startupReady: false });

  // Active log created across UTC midnight before critical-path completion holds the handoff.
  const activeDir = path.join(logsDir, '2026', '12', '02');
  fs.mkdirSync(activeDir, { recursive: true });
  const activeLog = path.join(activeDir, 'codex-desktop-cur-12215-t0-i1-000001-0.log');
  fs.writeFileSync(activeLog, '2026-12-02T00:00:01.000Z info [window-manager] window ready-to-show appearance=primary\n');
  const freshTime = new Date(nextDayNow);
  fs.utimesSync(activeLog, freshTime, freshTime);
  assert.deepEqual(inspectCodexStartup(candidate, { logsDir, now: nextDayNow }), { startupReady: false });

  // Bootstrap failure marker marks startupFailed so controller stops touching the process.
  fs.appendFileSync(activeLog, '2026-12-02T00:00:02.000Z error Desktop bootstrap failed to start the main app\n');
  fs.utimesSync(activeLog, freshTime, freshTime);
  assert.deepEqual(inspectCodexStartup(candidate, { logsDir, now: nextDayNow }), { startupReady: false, startupFailed: true });

  // Critical-path completion marker unlocks the handoff immediately.
  fs.writeFileSync(activeLog, '2026-12-02T00:00:03.000Z info [startup] [3.100] Host startup critical-path phases completed\n');
  fs.utimesSync(activeLog, freshTime, freshTime);
  assert.deepEqual(inspectCodexStartup(candidate, { logsDir, now: nextDayNow }), { startupReady: true });
});

for (const background of [false, true]) {
test(`startWatcher waits for ChatGPT startup log completion before sending quit (background=${background})`, async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'startup-codex-ready-'));
  const logsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'startup-codex-logs-'));
  t.after(() => {
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(logsDir, { recursive: true, force: true });
  });
  const launchedAt = Date.now();
  const pid = 4242;
  const nowDate = new Date(launchedAt);
  const dayDir = path.join(
    logsDir,
    String(nowDate.getUTCFullYear()),
    String(nowDate.getUTCMonth() + 1).padStart(2, '0'),
    String(nowDate.getUTCDate()).padStart(2, '0'),
  );
  fs.mkdirSync(dayDir, { recursive: true });
  const logFile = path.join(dayDir, `codex-desktop-test-${pid}-t0-i1-000001-0.log`);
  fs.writeFileSync(logFile, 'info [window-manager] window ready-to-show appearance=primary\n');

  const phaseFile = path.join(root, 'phase.json');
  fs.writeFileSync(phaseFile, JSON.stringify({ step: 'baseline' }));
  const bridge = path.join(root, 'bridge');
  fs.writeFileSync(bridge, `#!${process.execPath}
const fs = require('node:fs'), path = require('node:path');
const root = __dirname, phaseFile = path.join(root, 'phase.json');
const mode = process.argv[2];
const emit = data => console.log(JSON.stringify(data));
if (mode === 'watch') {
  emit({ event: 'watching' });
  const waitBaseline = setInterval(() => {
    if (!fs.existsSync(path.join(root, 'baselined'))) return;
    clearInterval(waitBaseline);
    fs.writeFileSync(phaseFile, JSON.stringify({ step: 'running' }));
    emit({ event: 'NSWorkspaceDidLaunchApplicationNotification', pid: ${pid} });
  }, 40);
  setInterval(() => {}, 1000);
} else if (mode === 'snapshot') {
  const { step } = JSON.parse(fs.readFileSync(phaseFile, 'utf8'));
  if (step === 'baseline') fs.writeFileSync(path.join(root, 'baselined'), '1');
  const apps = step === 'running' ? [{
    key: '${pid}:${launchedAt}', pid: ${pid}, launchedAt: ${launchedAt},
    finishedLaunching: true, windows: 1, argumentsKnown: true, debugPort: null
  }] : step === 'reopened' ? [{
    key: '4343:${launchedAt + 1000}', pid: 4343, launchedAt: ${launchedAt + 1000},
    finishedLaunching: true, windows: 1, argumentsKnown: true, debugPort: 39222
  }] : [];
  emit({ apps, frontmostPid: step === 'running' ? ${background ? 1 : pid} : 1, inputIdleMs: 500, keyboardIdleMs: ${background ? 500 : 60000}, inputStamp: 11 });
} else if (mode === 'quit') {
  fs.appendFileSync(path.join(root, 'quits.log'), String(Date.now()) + '\\n');
  fs.writeFileSync(phaseFile, JSON.stringify({ step: 'exited' }));
  emit({ accepted: true });
} else if (mode === 'launch') {
  fs.writeFileSync(phaseFile, JSON.stringify({ step: 'reopened' }));
  emit({ launched: true, key: '4343:${launchedAt + 1000}', pid: 4343 });
} else if (mode === 'show') {
  emit({ shown: true });
} else {
  throw Error('Unexpected bridge operation: ' + mode);
}
`, { mode: 0o700 });

  let readyMarkedAt = 0;
  let resolveReopened;
  const reopened = new Promise(resolve => { resolveReopened = resolve; });
  const events = [];
  const watcher = startWatcher({
    root,
    settings: {
      app: '/fixture-chatgpt.app',
      port: 49222,
      allowClientRestart: true,
      startupLogsDir: logsDir,
      windowSettleMs: 100,
    },
    log: message => {
      events.push(message);
      if (message.startsWith('startup: waiting-startup ') && readyMarkedAt === 0) {
        setTimeout(() => {
          readyMarkedAt = Date.now();
          fs.appendFileSync(logFile, 'info [startup] [2.000] Host startup critical-path phases completed\n');
        }, 450);
      }
      if (message.startsWith('startup: reopened ')) resolveReopened();
    },
  });
  t.after(() => watcher.stop());

  await Promise.race([reopened, new Promise((_, reject) => {
    const timer = setTimeout(() => reject(new Error('Watcher did not reopen after startup completion')), 5000);
    timer.unref();
  })]);
  watcher.stop();
  await watcher.exited;

  const quits = fs.readFileSync(path.join(root, 'quits.log'), 'utf8').trim().split('\n').map(Number);
  assert.equal(quits.length, 1);
  assert.ok(readyMarkedAt > 0, 'expected waiting-startup before marking ready');
  assert.ok(quits[0] >= readyMarkedAt, `quit (${quits[0]}) must happen after startup completion marker (${readyMarkedAt})`);
  assert.ok(events.some(line => line.startsWith('startup: waiting-startup ')));
  const result = JSON.parse(fs.readFileSync(path.join(root, 'state.json'), 'utf8'));
  assert.equal(result.shown, !background);
});
}
