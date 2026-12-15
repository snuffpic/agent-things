'use strict';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawnSync } = require('node:child_process');

// Cover first-run macOS Gatekeeper/XProtect evaluation on freshly extracted bundles.
const CLAIM_LOCK_TIMEOUT_MS = 10000;

// The bundled bridge serializes PID inspection/replacement with a kernel file lock.
// A dead owner is reclaimed; a live owner is never expired by elapsed time.
function withStateFileLock(file, operation) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const lock = `${file}.write-lock`;
  const deadline = performance.now() + 3000;
  const delay = new Int32Array(new SharedArrayBuffer(4));
  while (true) {
    if (tryAcquirePidLock(lock)) break;
    if (performance.now() >= deadline) throw new Error('账本正由其他进程更新，请稍后重试');
    Atomics.wait(delay, 0, 0, 15);
  }
  try { return operation(); }
  finally { fs.unlinkSync(lock); }
}

function sha256File(file) {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

function isMatchingBridge(candidate, expectedHash) {
  if (!candidate) return false;
  try {
    fs.accessSync(candidate, fs.constants.X_OK);
    return fs.statSync(candidate).isFile() && sha256File(candidate) === expectedHash;
  } catch {
    return false;
  }
}

let bundledBridge;
let bundledBridgeHash;
function resolveLockBridge(file) {
  if (!bundledBridge) {
    bundledBridge = require('./native-bridge.cjs').verifyBridgeBundle(path.resolve(__dirname, '..'));
    bundledBridgeHash = sha256File(bundledBridge);
  }
  const candidates = [
    path.join(path.dirname(file), 'bridge'),
    path.join(os.homedir(), 'Library/Application Support/CodexSessionStatus/bridge'),
  ];
  for (const candidate of candidates) {
    if (candidate !== bundledBridge && isMatchingBridge(candidate, bundledBridgeHash)) {
      return candidate;
    }
  }
  return bundledBridge;
}

function tryAcquirePidLock(file) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const executable = resolveLockBridge(file);
  const result = spawnSync(executable, ['claim-lock', file, String(process.pid)], { encoding: 'utf8', timeout: CLAIM_LOCK_TIMEOUT_MS });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error('本机进程锁不可用，请重新同步安装组件');
  return JSON.parse(result.stdout).acquired === true;
}
module.exports = { withStateFileLock, tryAcquirePidLock, CLAIM_LOCK_TIMEOUT_MS, resolveLockBridge };
