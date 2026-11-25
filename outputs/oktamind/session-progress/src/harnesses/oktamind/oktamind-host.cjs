'use strict';
// Host half of the OKtaMind plugin (runs inside the OKtaMind backend; OKtaMind loads it because `session-progress` is a first-party code plugin).
//
// Operations the page calls through ctx.host.call (all return a `{ status, body }` envelope, like the HTTP endpoints the sidebar was written for):
//   getSession    { sessionId, title? }              read one session's progress        (was GET  /api/session)
//   performAction { sessionId, action, payload? }    save / clear / update-request      (was POST /api/action)
//   locate        { sessionId, source? }             jump to a source message           (was POST /api/locate)
//   watch         {}                                 start pushing changes, return the current summary of every session with progress
// Changes are announced with ctx.events, whoever made them (the model through the MCP server, or the user in the sidebar):
//   summary  (all pages)                  { revision, items: { [sessionId]: item | null } }   feeds the marks in front of session rows
//   session  (pages with that session)    { sessionId, session }                              feeds the sidebar card
// Change detection watches the ledger file itself (fs.watch on the data directory plus a slow poll as a fallback), because the model
// writes it from the separate MCP server process; there is no tool-call-finished hook to rely on and none is needed.
const fs = require('node:fs');
const path = require('node:path');
const { OktamindProgressService } = require('./oktamind-service.cjs');
const { LEDGER_FILE } = require('./oktamind-adapter.cjs');

exports.name = 'session-progress';
exports.inject = ['events', 'remote'];

const DEBOUNCE_MS = 80;
const POLL_MS = 1500;
// Keep each push well under the platform's per-event size limit and burst budget.
const SUMMARY_CHUNK = 100;
const MAX_SESSION_EVENTS_PER_REFRESH = 20;

function packageVersion() {
  try { return JSON.parse(fs.readFileSync(path.join(__dirname, '../../../package.json'), 'utf8')).version || ''; } catch { return ''; }
}

function failure(error) {
  return { status: 500, body: { error: error?.message || String(error) } };
}

function argsObject(args) {
  return args && typeof args === 'object' && !Array.isArray(args) ? args : {};
}

/** Calls `onChange` (debounced) whenever the ledger file may have changed. Returns a stop function. */
function watchLedger(file, onChange, { debounceMs = DEBOUNCE_MS, pollMs = POLL_MS } = {}) {
  const base = path.basename(file);
  let timer = null;
  let stopped = false;
  const schedule = () => {
    if (stopped || timer) return;
    timer = setTimeout(() => { timer = null; if (!stopped) onChange(); }, debounceMs);
    timer.unref?.();
  };
  let watcher = null;
  try {
    watcher = fs.watch(path.dirname(file), { persistent: false }, (_event, name) => { if (!name || String(name).startsWith(base)) schedule(); });
    watcher.on('error', () => {});
  } catch { /* the poll below still catches changes */ }
  fs.watchFile(file, { interval: pollMs, persistent: false }, (current, previous) => { if (current.mtimeMs !== previous.mtimeMs || current.size !== previous.size) schedule(); });
  return () => {
    stopped = true;
    if (timer) clearTimeout(timer);
    try { watcher?.close(); } catch { /* already closed */ }
    fs.unwatchFile(file);
  };
}

exports.apply = (ctx) => {
  let service = null;
  const open = () => service || (service = new OktamindProgressService({ dataDir: ctx.dataDir, version: packageVersion() }));

  let warnedAt = 0;
  const warnOnce = (message) => {
    const now = Date.now();
    if (now - warnedAt < 30000) return;
    warnedAt = now;
    ctx.logger.warn(message);
  };
  const emit = (type, payload, options) => {
    try { ctx.events.emit(type, payload, options); } catch (error) {
      if (error?.code === 'PLUGIN_SCOPE_DISPOSED') return;
      warnOnce(`推送 ${type} 失败：${error?.message || error}`);
    }
  };

  /** Announce whatever changed since the last look. Safe to call at any time and from several triggers. */
  const announce = () => {
    let changes;
    try { changes = open().refresh(); } catch (error) { warnOnce(`读取进度账本失败：${error?.message || error}`); return; }
    if (!changes.length) return;
    const revision = service.store.data.revision || 0;
    for (let i = 0; i < changes.length; i += SUMMARY_CHUNK) {
      const items = {};
      for (const change of changes.slice(i, i + SUMMARY_CHUNK)) items[change.sessionId] = change.item;
      emit('summary', { revision, items });
    }
    for (const change of changes.slice(0, MAX_SESSION_EVENTS_PER_REFRESH)) {
      try { emit('session', { sessionId: change.sessionId, session: service.sidebarSession(change.sessionId) }, { sessionId: change.sessionId }); } catch (error) {
        warnOnce(`整理会话进度失败：${error?.message || error}`);
      }
    }
  };

  const guarded = (fn) => async (args, call) => {
    try { return fn(argsObject(args), call); } catch (error) { return failure(error); }
  };
  const sessionOf = (args, call) => (typeof args.sessionId === 'string' && args.sessionId.trim() ? args.sessionId : call.sessionId);

  ctx.remote.register('getSession', guarded((args, call) => open().getSession(sessionOf(args, call), { title: args.title })));
  ctx.remote.register('performAction', guarded((args, call) => {
    const response = open().performAction({ sessionId: sessionOf(args, call), action: args.action, payload: argsObject(args.payload) });
    // The watcher would notice too; announcing now keeps the other pages from lagging behind the page that clicked.
    if (response.status === 200) announce();
    return response;
  }));
  ctx.remote.register('locate', guarded((args, call) => open().locate({ sessionId: sessionOf(args, call), source: args.source })));
  ctx.remote.register('watch', guarded(() => ({ status: 200, body: open().summary() })));

  // Baseline first (so history is not re-announced), then watch.
  try { open().summary(); } catch (error) { ctx.logger.warn(`进度账本暂时无法读取，界面会显示错误：${error?.message || error}`); }
  const stop = watchLedger(path.join(ctx.dataDir, LEDGER_FILE), announce);
  ctx.effect(() => stop);
};

exports._internals = { watchLedger };
