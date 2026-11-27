'use strict';
// Host half of the OKtaMind plugin (runs inside the OKtaMind backend; OKtaMind loads it because `session-progress` is a first-party code plugin).
//
// Operations the page calls through ctx.host.call (all return a `{ status, body }` envelope, like the HTTP endpoints the sidebar was written for):
//   getSession    { sessionId, title? }              read one session's progress        (was GET  /api/session)
//   performAction { sessionId, action, payload? }    save / clear / update-request      (was POST /api/action)
//   locate        { sessionId, source? }             jump to a source message           (was POST /api/locate)
//   watch         {}                                 start pushing changes, return the current summary of every session with progress
//   getCard       { sessionId }                      what the compact card renders: { session, analysisState, snapshot, key }
//   rpc           { message }                        one message of the compact card's protocol (update / clear / analyze / analysis-state …)
//   getSettings   {}                                 how "更新进度" picks its model, plus the models the host offers
//   saveSettings  { mode, agentId?, label? }         mode 'background' (follow the host's background models) or 'pinned' (one model)
//   listModels    {}                                 the online models the host offers (ctx.sideAsk.listModels)
// "更新进度" (performAction analyze, the compact card, and the /things analyze command) asks a side model through ctx.sideAsk with the
// user action of the call, then writes the answer into the ledger the way the MCP tool update_session_tasks does.
// The `/things` command (ctx.commands, view: true) shows the progress card in the conversation without going to the model.
// Changes are announced with ctx.events, whoever made them (the model through the MCP server, or the user in the sidebar):
//   summary  (all pages)                  { revision, items: { [sessionId]: item | null } }   feeds the marks in front of session rows
//   session  (pages with that session)    { sessionId, session }                              feeds the sidebar card
// Change detection watches the ledger file itself (fs.watch on the data directory plus a slow poll as a fallback), because the model
// writes it from the separate MCP server process; there is no tool-call-finished hook to rely on and none is needed.
const fs = require('node:fs');
const path = require('node:path');
const { OktamindProgressService } = require('./oktamind-service.cjs');
const { LEDGER_FILE } = require('./oktamind-adapter.cjs');
const { AnalysisFailure, buildAnalysisPrompt } = require('./oktamind-analysis.cjs');

exports.name = 'session-progress';
exports.inject = ['events', 'remote', 'commands', 'sideAsk'];

const SETTINGS_FILE = 'analysis-settings.json';
const ANALYSIS_TIMEOUT_MS = 180000;
const MAX_AGENT_ID_LENGTH = 200;
const MAX_LABEL_LENGTH = 120;
const COMMAND_HINT = '想让模型做什么，或 analyze · 0-100 · done · clear · note 备注';
const COMMAND_DESCRIPTION = '查看当前会话的进度卡片；后面写一句话会带上进度技能发给模型，analyze、0-100、done、clear、note 备注在本地直接执行';
// These arguments run locally (0 ms, no model, not in the context); anything else is sent to the model with the skill, as Claude Code
// does for `/skill text`. Keep in step with OktamindProgressService.handleCommand.
const COMMAND_LOCAL_ARGS = '(?:|show|status|查看|状态|analy[sz]e|分析|clear|reset|清除|清空|\\d{1,3}%?|done|completed|unfinished|unstarted|(?:note|备注)\\s+[\\s\\S]+)';
const SKILL_NAME = 'session-progress';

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

const FRIENDLY = {
  USER_ACTION_REQUIRED: '这次操作已失效，请重新点击“更新进度”',
  USER_ACTION_EXPIRED: '这次操作已失效，请重新点击“更新进度”',
  USER_ACTION_EXHAUSTED: '这次操作已失效，请重新点击“更新进度”',
  USER_ACTION_FORBIDDEN: '这次操作已失效，请重新点击“更新进度”',
  SIDE_ASK_UNSUPPORTED: '当前会话暂不支持更新进度',
  SIDE_ASK_NO_SESSION: '没有找到这个会话',
  SIDE_ASK_NO_MODEL: '这个会话还没有可用的对话模型',
  SIDE_ASK_EMPTY: '模型没有给出回答，请重试',
  SIDE_ASK_BAD_REQUEST: '更新进度的请求无效，请重试',
  PLUGIN_SCOPE_DISPOSED: '插件已停用，更新进度被中断',
};

/** What the user is told about a failed run, and the code recorded in the ledger. Raw host or model errors are never shown. */
function describeFailure(error, { pinned = false, timedOut = false } = {}) {
  const code = typeof error?.code === 'string' ? error.code : '';
  if (error instanceof AnalysisFailure) return { code, message: error.message };
  if (timedOut) return { code: 'REQUEST_TIMEOUT', message: '更新进度超时，请重试' };
  if (code === 'MODEL_UNAVAILABLE') {
    return { code, message: pinned ? '钉住的分析模型当前不可用，请在插件设置里改回“跟随后台默认”或另选模型' : '没有可用的后台模型，请先在设置里配置模型' };
  }
  if (FRIENDLY[code]) return { code, message: FRIENDLY[code] };
  if (error?.name === 'AbortError') return { code: 'REQUEST_CANCELLED', message: '更新进度已取消' };
  return { code: 'ANALYSIS_FAILED', message: '更新进度失败，请重试' };
}

function readSettings(dataDir) {
  try {
    const value = JSON.parse(fs.readFileSync(path.join(dataDir, SETTINGS_FILE), 'utf8'));
    if (value?.mode === 'pinned' && typeof value.agentId === 'string' && value.agentId.trim()) {
      return { mode: 'pinned', agentId: value.agentId.trim().slice(0, MAX_AGENT_ID_LENGTH), label: typeof value.label === 'string' ? value.label.slice(0, MAX_LABEL_LENGTH) : '' };
    }
  } catch { /* no file or unreadable: follow the host's background models */ }
  return { mode: 'background', agentId: '', label: '' };
}

function writeSettings(dataDir, settings) {
  fs.mkdirSync(dataDir, { recursive: true });
  const target = path.join(dataDir, SETTINGS_FILE);
  const temporary = `${target}.${process.pid}.tmp`;
  try {
    fs.writeFileSync(temporary, JSON.stringify(settings, null, 2) + '\n', { mode: 0o600 });
    fs.renameSync(temporary, target);
  } finally { if (fs.existsSync(temporary)) fs.unlinkSync(temporary); }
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
  const open = () => service || (service = new OktamindProgressService({ dataDir: ctx.dataDir, version: packageVersion(), analyzeAvailable: Boolean(ctx.sideAsk) }));
  const runs = new Map(); // sessionId -> { controller, dispose } of the runs in flight (bounded by the sessions the user clicks in)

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

  /** The model "更新进度" asks: the host's background models, or the one the user pinned in the plugin's settings. */
  const modelChoice = () => {
    const settings = readSettings(ctx.dataDir);
    return settings.mode === 'pinned' ? { model: { agentId: settings.agentId }, pinned: true } : { model: 'background', pinned: false };
  };

  /**
   * Starts "更新进度" for a session; the answer is written when the model has replied (and announced like any ledger change).
   * @returns {{ started: boolean, recorded?: boolean, message?: string }} recorded: the failure is already in the ledger
   */
  const startAnalysis = ({ sessionId, userAction }) => {
    if (!ctx.sideAsk?.start) return { started: false, message: '当前宿主不支持更新进度' };
    const svc = open();
    if (runs.has(sessionId)) return { started: false, message: '正在更新进度，请稍候' };
    let run;
    try { run = svc.beginAnalysis(sessionId); } catch (error) { return { started: false, message: error?.message || '无法开始更新进度' }; }
    const { model, pinned } = modelChoice();
    const controller = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => { timedOut = true; controller.abort(Object.assign(new Error('更新进度超时'), { name: 'AbortError' })); }, ANALYSIS_TIMEOUT_MS);
    timer.unref?.();
    const fail = (error) => {
      const { code, message } = describeFailure(error, { pinned, timedOut });
      if (code === 'ANALYSIS_FAILED') warnOnce(`更新进度失败：${error?.message || error}`);
      svc.failAnalysis(sessionId, { sequence: run.sequence, error: message, errorCode: code });
      return message;
    };
    let handle;
    try {
      handle = ctx.sideAsk.start({ sessionId, prompt: buildAnalysisPrompt(svc.analysisContext(sessionId)), userAction, model, signal: controller.signal });
    } catch (error) {
      clearTimeout(timer);
      const message = fail(error);
      announce();
      return { started: false, recorded: true, message };
    }
    runs.set(sessionId, { controller, dispose: () => handle.dispose?.() });
    announce(); // the run is "pending" in the ledger now: every page shows "更新中"
    Promise.resolve(handle.result).then(
      (answer) => { svc.completeAnalysis(sessionId, { sequence: run.sequence, text: answer?.text }); },
    ).catch((error) => { fail(error); }).finally(() => {
      clearTimeout(timer);
      runs.delete(sessionId);
      try { handle.dispose?.(); } catch { /* already finished */ }
      announce();
    });
    return { started: true };
  };

  const guarded = (fn) => async (args, call) => {
    try { return fn(argsObject(args), call); } catch (error) { return failure(error); }
  };
  const sessionOf = (args, call) => (typeof args.sessionId === 'string' && args.sessionId.trim() ? args.sessionId : call.sessionId);

  ctx.remote.register('getSession', guarded((args, call) => open().getSession(sessionOf(args, call), { title: args.title })));
  ctx.remote.register('performAction', guarded((args, call) => {
    const sessionId = sessionOf(args, call);
    if (args.action === 'analyze') {
      if (typeof sessionId !== 'string' || !sessionId.trim()) return { status: 400, body: { error: '请先打开或选择一个会话' } };
      const outcome = startAnalysis({ sessionId: sessionId.trim(), userAction: call.userAction });
      if (!outcome.started && !outcome.recorded) return { status: 409, body: { error: outcome.message || '无法开始更新进度' } };
      return { status: 200, body: { ok: true, started: outcome.started, ...(outcome.message ? { message: outcome.message } : {}), session: open().sidebarSession(sessionId, { title: argsObject(args.payload).title }) } };
    }
    const response = open().performAction({ sessionId, action: args.action, payload: argsObject(args.payload) });
    // The watcher would notice too; announcing now keeps the other pages from lagging behind the page that clicked.
    if (response.status === 200) announce();
    return response;
  }));
  ctx.remote.register('locate', guarded((args, call) => open().locate({ sessionId: sessionOf(args, call), source: args.source })));
  ctx.remote.register('watch', guarded(() => ({ status: 200, body: open().summary() })));
  ctx.remote.register('getCard', guarded((args, call) => {
    const sessionId = sessionOf(args, call);
    if (typeof sessionId !== 'string' || !sessionId.trim()) return { status: 400, body: { error: '请先打开或选择一个会话' } };
    try { return { status: 200, body: open().cardPayload(sessionId) }; } catch (error) { return failure(error); }
  }));
  ctx.remote.register('rpc', guarded((args, call) => {
    const message = argsObject(args.message);
    if (message.type === 'analyze') {
      const sessionId = (() => { try { return open().sessionIdFromKey(String(message.key || '')); } catch { return ''; } })();
      const outcome = sessionId ? startAnalysis({ sessionId, userAction: call.userAction }) : { started: false, message: '会话标识无效' };
      const reply = open().cardRpc(message);
      if (!outcome.started && !outcome.recorded && !reply.error) {
        const text = outcome.message || '无法开始更新进度';
        return { status: 200, body: { ...reply, error: text, errorInfo: { code: 'ANALYSIS_FAILED', message: text, retryable: true } } };
      }
      return { status: 200, body: reply };
    }
    const reply = open().cardRpc(message);
    if (message.type === 'update' || message.type === 'clear') announce();
    return { status: 200, body: reply };
  }));

  const settingsPayload = async () => {
    const settings = readSettings(ctx.dataDir);
    let models = null;
    let modelsError = '';
    try {
      const listed = typeof ctx.sideAsk?.listModels === 'function' ? await ctx.sideAsk.listModels() : [];
      models = (Array.isArray(listed) ? listed : []).filter(item => item && typeof item.agentId === 'string' && item.agentId)
        .map(item => ({ agentId: item.agentId, label: String(item.label || item.agentId).slice(0, MAX_LABEL_LENGTH), provider: String(item.provider || '').slice(0, MAX_LABEL_LENGTH) }));
    } catch (error) {
      modelsError = '读取可用模型失败，请稍后重试';
      warnOnce(`读取可用模型失败：${error?.message || error}`);
    }
    return { settings, models, modelsError, pinnedAvailable: settings.mode !== 'pinned' || !models || models.some(item => item.agentId === settings.agentId) };
  };
  ctx.remote.register('getSettings', guarded(async () => ({ status: 200, body: await settingsPayload() })));
  ctx.remote.register('listModels', guarded(async () => ({ status: 200, body: { models: (await settingsPayload()).models || [] } })));
  ctx.remote.register('saveSettings', guarded(async (args) => {
    let next;
    if (args.mode === 'pinned') {
      const agentId = typeof args.agentId === 'string' ? args.agentId.trim() : '';
      if (!agentId || agentId.length > MAX_AGENT_ID_LENGTH) return { status: 400, body: { error: '请选择一个模型' } };
      next = { mode: 'pinned', agentId, label: typeof args.label === 'string' ? args.label.slice(0, MAX_LABEL_LENGTH) : '' };
    } else if (args.mode === 'background') {
      next = { mode: 'background', agentId: '', label: '' };
    } else {
      return { status: 400, body: { error: '设置无效' } };
    }
    writeSettings(ctx.dataDir, next);
    return { status: 200, body: await settingsPayload() };
  }));

  // /things: the card is the answer (the page renders it from the progress ledger); the handler only does what the arguments ask.
  const registerCommand = () => ctx.commands.register({
    name: 'things',
    description: COMMAND_DESCRIPTION,
    input: { hint: COMMAND_HINT },
    view: true,
    forward: { local: COMMAND_LOCAL_ARGS, skill: SKILL_NAME },
    handler: async (invocation) => {
      const result = open().handleCommand(invocation?.sessionId, invocation?.rawInput, {
        analyze: (sessionId) => startAnalysis({ sessionId, userAction: invocation?.userAction }),
      });
      announce();
      return result;
    },
  });
  try { Promise.resolve(registerCommand()).catch((error) => { ctx.logger.warn(`登记 /things 命令失败：${error?.message || error}`); }); } catch (error) { ctx.logger.warn(`登记 /things 命令失败：${error?.message || error}`); }

  // Baseline first (so history is not re-announced), then watch.
  try { open().summary(); } catch (error) { ctx.logger.warn(`进度账本暂时无法读取，界面会显示错误：${error?.message || error}`); }
  const stop = watchLedger(path.join(ctx.dataDir, LEDGER_FILE), announce);
  ctx.effect(() => () => {
    stop();
    for (const run of [...runs.values()]) { try { run.controller.abort(Object.assign(new Error('插件已停用'), { name: 'AbortError' })); run.dispose(); } catch { /* shutting down */ } }
  });
};

exports._internals = { watchLedger, readSettings, describeFailure, SETTINGS_FILE };
