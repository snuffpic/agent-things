'use strict';
// Portable write lock for the OKtaMind plugin. Built into the plugin package under the core name
// `src/state-file-lock.cjs`, replacing the macOS-only lock that needs the native launch bridge
// (the plugin runs inside OKtaMind's sandboxed MCP process and inside its backend, neither has the bridge).
// Only Node built-ins. One writer at a time per ledger file; a lock whose owner died is reclaimed.
const fs = require('node:fs');
const path = require('node:path');

const ACQUIRE_TIMEOUT_MS = 3000;
// A ledger transaction takes milliseconds. A lock older than this is treated as abandoned even if the pid looks alive.
const STALE_AFTER_MS = 30000;
// Window between creating the lock file and writing the pid into it.
const EMPTY_GRACE_MS = 2000;

function ownerAlive(pid) {
  try { process.kill(pid, 0); return true; } catch (error) {
    // EPERM etc.: the process exists but is not ours (or the sandbox forbids probing). Treat as alive and let the age limit decide.
    return error.code !== 'ESRCH';
  }
}

function readOwner(lock) {
  try { return fs.readFileSync(lock, 'utf8').trim(); } catch (error) { if (error.code === 'ENOENT') return null; throw error; }
}

function reclaim(lock, observedOwner) {
  // Re-check just before moving the lock away so two reclaimers do not both win.
  if (readOwner(lock) !== observedOwner) return;
  const parked = `${lock}.stale.${process.pid}.${Date.now()}`;
  try { fs.renameSync(lock, parked); } catch (error) { if (error.code === 'ENOENT') return; throw error; }
  try { fs.unlinkSync(parked); } catch { /* already cleaned */ }
}

function tryAcquire(lock) {
  try {
    const fd = fs.openSync(lock, 'wx', 0o600);
    try { fs.writeSync(fd, String(process.pid)); } finally { fs.closeSync(fd); }
    return true;
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
  }
  const owner = readOwner(lock);
  if (owner === null) return false;
  let age;
  try { age = Date.now() - fs.statSync(lock).mtimeMs; } catch (error) { if (error.code === 'ENOENT') return false; throw error; }
  const pid = Number(owner);
  if (!owner) { if (age > EMPTY_GRACE_MS) reclaim(lock, owner); } else if (!Number.isInteger(pid) || pid <= 0 || !ownerAlive(pid) || age > STALE_AFTER_MS) reclaim(lock, owner);
  return false;
}

function withStateFileLock(file, operation) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const lock = `${file}.write-lock`;
  const deadline = performance.now() + ACQUIRE_TIMEOUT_MS;
  const delay = new Int32Array(new SharedArrayBuffer(4));
  while (!tryAcquire(lock)) {
    if (performance.now() >= deadline) throw new Error('账本正由其他进程更新，请稍后重试');
    Atomics.wait(delay, 0, 0, 15);
  }
  try { return operation(); } finally {
    // Release only our own lock: if the age limit let someone else take over, do not delete theirs.
    try { if (readOwner(lock) === String(process.pid)) fs.unlinkSync(lock); } catch { /* already gone */ }
  }
}

module.exports = { withStateFileLock };
