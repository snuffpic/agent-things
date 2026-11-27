'use strict';
// Host-half service of the OKtaMind plugin: reads and writes the same ledger file the MCP server writes
// (<PLUGIN_DATA>/progress-ledger.json), and turns it into what the shared progress sidebar and the session-row marks need.
//
// The sidebar was written against four endpoints (/api/session, /api/action, /api/locate, /api/ticket) plus an event stream.
// Here those become plain methods that return `{ status, body }` envelopes (so the page side can answer fetch() with them)
// and a change detector that says which sessions changed since the last look.
const crypto = require('node:crypto');
const path = require('node:path');
const { ManualStatusStore } = require('../../manual-status-store.cjs');
const { sessionView } = require('../../session-view.cjs');
const { progressError, errorDetails } = require('../../progress-error.cjs');
const { LEDGER_FILE, LANG } = require('./oktamind-adapter.cjs');
const { mergeAnalysis } = require('../../analysis-ledger.cjs');
const { normalizeProjectPath } = require('../../project-path.cjs');
const { AnalysisFailure, parseAnalysisText, normalizeDelta } = require('./oktamind-analysis.cjs');

const MAX_SESSION_ID_LENGTH = 400;
const MAX_TITLE_LENGTH = 200;

const ok = body => ({ status: 200, body });
const fail = (status, error, errorInfo) => ({ status, body: errorInfo ? { error, errorInfo } : { error } });

class OktamindProgressService {
  /** @param {{ dataDir: string, version?: string, analyzeAvailable?: boolean }} options analyzeAvailable: the host can run "更新进度" (it has the side-ask service) */
  constructor({ dataDir, version = '', analyzeAvailable = false } = {}) {
    if (typeof dataDir !== 'string' || !path.isAbsolute(dataDir)) throw new TypeError('OktamindProgressService needs an absolute dataDir');
    this.stateFile = path.join(dataDir, LEDGER_FILE);
    this.version = version;
    this.analyzeAvailable = analyzeAvailable;
    this.store = new ManualStatusStore(this.stateFile, { lang: LANG });
    // A run that was in flight when the previous host process went away would stay "pending" for ever and block the next one.
    try { this.store.recoverPending(); } catch { /* an unreadable ledger is reported by the first read */ }
    // bounded: one signature per session that has ever had a ledger entry; entries are replaced, never accumulated per change
    this.signatures = new Map();
    this.baselined = false;
  }

  /** The page speaks in session ids; the ledger keys are `["local","local:<id>"]` (what the MCP server produces for the same id). */
  keyFor(rawId) {
    const id = typeof rawId === 'string' ? rawId.trim() : '';
    if (!id || id.length > MAX_SESSION_ID_LENGTH || this.store.validKey(id)) throw progressError('INVALID_ARGUMENT', '会话标识无效', false, LANG);
    return this.store.resolveKey(id);
  }

  sessionIdFromKey(key) {
    const identity = JSON.parse(key);
    return String(identity[1]).replace(/^local:/, '');
  }

  _capabilities() {
    // analyze: the host half asks a side model (ctx.sideAsk) and writes the answer into the ledger.
    return { read: true, save: true, clear: true, analyze: this.analyzeAvailable, watch: true, locate: false, update: false };
  }

  /** What the sidebar renders for one session (same shape the other hosts give it as `sidebarSession`). */
  sidebarSession(rawId, { title = '' } = {}) {
    this.store.reloadIfModified();
    const sessionId = String(rawId).trim();
    const key = this.keyFor(sessionId);
    const projection = this.store.readSessionProjection(key);
    const view = sessionView(this.store, key, { projectGit: null, capabilities: this._capabilities(), projection, lang: LANG });
    const record = projection.record?.state ? projection.record : null;
    const tasks = view.tasks || [];
    const ledgerPercent = typeof projection.analysis?.ledger?.percent === 'number' ? projection.analysis.ledger.percent : null;
    const progress = typeof record?.progress === 'number' ? record.progress : ledgerPercent;
    const cleanTitle = typeof title === 'string' ? title.trim().slice(0, MAX_TITLE_LENGTH) : '';
    return {
      conversationId: sessionId,
      key,
      ...(cleanTitle ? { title: cleanTitle } : {}),
      lang: LANG,
      state: record?.state || (progress === 100 ? 'completed' : progress > 0 ? 'unfinished' : 'unstarted'),
      progress: record ? progress : null,
      note: record?.note ?? '',
      summary: projection.analysis?.ledger?.summary || record?.note || '',
      tasks,
      totalTasks: tasks.length,
      completedTasks: tasks.filter(task => task.status === 'done').length,
      recordRevision: view.recordRevision ?? 0,
      revision: projection.revision || 0,
      updatedAt: record?.updatedAt ?? null,
      analyzing: this._analysisPending(projection),
      analysisStatus: this._analysisStatus(view, projection),
      projectGit: null,
      capabilities: view.capabilities,
    };
  }

  _analysisPending(projection) {
    return (projection.timelineSummary || []).some(item => item.source === 'analysis' && item.status === 'pending');
  }

  /** The sidebar prints `analysisStatus.error` as text, so a failed run carries its message (the shared view only has an error object). */
  _analysisStatus(view, projection) {
    if (view.analysis?.status !== 'failed') return view.analysis;
    const failed = [...(projection.timelineSummary || [])].reverse().find(item => item.source === 'analysis' && item.status === 'failed');
    return { ...view.analysis, error: failed?.error || view.analysis.error?.message || '' };
  }

  /** /api/session */
  getSession(rawId, { title = '' } = {}) {
    try {
      if (!String(rawId || '').trim()) return ok({ ok: true, lang: LANG, session: null, title: '' });
      const session = this.sidebarSession(rawId, { title });
      return ok({ ok: true, lang: LANG, session, title: session.title || '' });
    } catch (error) {
      return this._failure(error, 500);
    }
  }

  /** /api/action */
  performAction({ sessionId, action, payload = {} } = {}) {
    try {
      if (action === 'app-update-info' || action === 'app-update-start') {
        // The plugin is updated from OKtaMind's plugin manager, not by the sidebar.
        return ok({ updateInfo: { available: false, unsupported: true, currentVersion: this.version, command: '' } });
      }
      if (!String(sessionId || '').trim()) return fail(400, '请先打开或选择一个会话');
      const id = String(sessionId).trim();
      const key = this.keyFor(id);
      if (action === 'update' || action === 'save') {
        const record = payload?.record;
        if (record?.state === 'pushed') throw progressError('CAPABILITY_UNAVAILABLE', '当前宿主不支持“已推送”状态，请使用“已完成”', false, LANG);
        this.store.reloadIfModified();
        const current = this.store.data.records?.[key];
        const expectedRevision = Number.isInteger(payload?.expectedRevision) ? payload.expectedRevision : (current?.revision ?? 0);
        if (record === null) this.store.update({ key, expectedRevision, record: null });
        else this.store.update({ key, expectedRevision, record });
        return ok({ ok: true, session: this.sidebarSession(id, { title: payload?.title }) });
      }
      if (action === 'clear') {
        this.store.reloadIfModified();
        const current = this.store.data.records?.[key];
        const expectedRevision = Number.isInteger(payload?.expectedRevision) ? payload.expectedRevision : (current?.revision ?? 0);
        this.store.update({ key, expectedRevision, record: null });
        return ok({ ok: true, session: this.sidebarSession(id, { title: payload?.title }) });
      }
      if (action === 'analyze') {
        // The host half starts the run (it owns ctx.sideAsk and the user action); here the answer is only the current state.
        return ok({ ok: true, started: false, session: this.sidebarSession(id, { title: payload?.title }) });
      }
      throw progressError('INVALID_ARGUMENT', '未知操作', false, LANG);
    } catch (error) {
      return this._failure(error, 400);
    }
  }

  // ── "更新进度": the ledger side of a run (the host half asks the model) ────────────────────────────────────────────────
  /** Marks a run as pending in the ledger. Throws when one is already running for the session. @returns {{ sequence: number }} */
  beginAnalysis(rawId) {
    const key = this.keyFor(rawId);
    this.store.reloadIfModified();
    return { key, sequence: this.store.beginAnalysis(key, null) };
  }

  /** What the question to the model needs: the tasks the ledger holds now. */
  analysisContext(rawId) {
    const key = this.keyFor(rawId);
    const projection = this.store.readSessionProjection(key);
    return { summary: projection.analysis?.ledger?.summary || '', tasks: projection.record?.state === null ? [] : (projection.analysis?.ledger?.tasks || []) };
  }

  /**
   * Reads the model's answer and writes it like the MCP tool update_session_tasks does (same merge, same record/revision rules:
   * the record only follows the run when no manual change happened after it started).
   */
  completeAnalysis(rawId, { sequence, text }) {
    const key = this.keyFor(rawId);
    return this.store.transaction(() => {
      this.store.reloadIfModified();
      const analysis = this.store.data.analysis?.[key];
      const previousRecord = this.store.data.records?.[key];
      const current = previousRecord?.state === null ? [] : (analysis?.ledger?.tasks || []);
      const ref = `m${sequence}`;
      const delta = normalizeDelta(parseAnalysisText(text), current, ref);
      if (!delta.summary) delta.summary = analysis?.ledger?.summary || '';
      const sources = { ...(analysis?.sources || {}), [ref]: { actionSequence: sequence, requestedAt: Date.now() } };
      const ledger = mergeAnalysis(previousRecord?.state === null ? null : analysis?.ledger, delta, Object.keys(sources), { lang: LANG });
      let projectPath;
      try { projectPath = normalizeProjectPath(previousRecord?.projectPath) || undefined; } catch { projectPath = undefined; }
      return this.store.finishAnalysis(key, sequence, {
        ledger, sources, checkpoint: analysis?.checkpoint, boundary: null,
        projectGit: { status: 'unknown', hasRepository: false, hasRemote: false, projectPath },
      });
    });
  }

  /** Closes a pending run as failed. Never throws: it runs while another error is being reported. */
  failAnalysis(rawId, { sequence, error, errorCode }) {
    try {
      const key = this.keyFor(rawId);
      this.store.finishAnalysis(key, sequence, { error: String(error || '更新进度失败'), errorCode: errorCode || 'ANALYSIS_FAILED' });
    } catch { /* the run was already closed (for example the progress was cleared meanwhile) */ }
  }

  /** The reply the compact card (installCodexSessionStatus in an embedded page) reads: view, history, and the snapshot of its own record. */
  cardPayload(rawId) {
    this.store.reloadIfModified();
    const sessionId = String(rawId).trim();
    const key = this.keyFor(sessionId);
    const projection = this.store.readSessionProjection(key);
    const session = sessionView(this.store, key, { projectGit: null, capabilities: this._capabilities(), projection, lang: LANG });
    const snapshot = this.store.snapshot();
    const own = snapshot.records?.[key];
    return {
      session,
      analysisState: this.store.analysisState(key),
      snapshot: { version: snapshot.version, revision: snapshot.revision, lang: LANG, records: own ? { [key]: own } : {}, analyzingKeys: (snapshot.analyzingKeys || []).filter(item => item === key) },
      key,
      sessionId,
      lang: LANG,
    };
  }

  /**
   * One message of the compact card's protocol (the types installCodexSessionStatus sends). `analyze` is answered by the caller (host half).
   * Returns the reply object the card's `reply()` expects.
   */
  cardRpc(message = {}) {
    const requestId = typeof message.requestId === 'string' ? message.requestId : '';
    try {
      const type = message.type;
      if (type === 'list' || type === 'panel-event' || type === 'cancel-request' || type === 'open-pane') return { requestId, ok: true, lang: LANG };
      if (type === 'app-update-info' || type === 'app-update-start') return { requestId, updateInfo: { available: false, unsupported: true, currentVersion: this.version, command: '' }, lang: LANG };
      const sessionId = this.sessionIdFromKey(typeof message.key === 'string' ? message.key : '');
      if (type === 'project-git') return { requestId, projectGit: { status: 'unknown', hasRepository: false, hasRemote: false }, lang: LANG };
      if (type === 'locate-source') throw progressError('CAPABILITY_UNAVAILABLE', 'OKtaMind 暂不支持从任务跳转到会话中的原消息', false, LANG);
      if (type === 'update' || type === 'clear') {
        const response = this.performAction({ sessionId, action: type, payload: type === 'update' ? { expectedRevision: message.expectedRevision, record: message.record } : { expectedRevision: message.expectedRevision } });
        if (response.status !== 200) throw Object.assign(new Error(response.body.error), response.body.errorInfo || {});
      } else if (type !== 'analysis-state' && type !== 'analyze') {
        throw progressError('INVALID_ARGUMENT', '未知操作', false, LANG);
      }
      return { requestId, ...this.cardPayload(sessionId) };
    } catch (error) {
      const info = errorDetails(error, 'HOST_UNAVAILABLE', LANG);
      return { requestId, error: error?.message || info.message, errorInfo: info, lang: LANG };
    }
  }

  // ── /things ───────────────────────────────────────────────────────────────────────────────────────────────────────
  /**
   * The command the user types in the composer. Arguments follow the DSH adapter: nothing shows the card, analyze runs the update,
   * 0-100 / done / unfinished / unstarted set the mark, clear removes it, anything else (or `note …`) is saved as the note.
   * @param {{ analyze: (sessionId: string) => ({ started: boolean, message?: string }) }} hooks
   */
  handleCommand(rawSessionId, rawInput = '', hooks = {}) {
    const sessionId = typeof rawSessionId === 'string' ? rawSessionId.trim() : '';
    if (!sessionId) return { kind: 'error', text: '请先打开一个会话再使用 /things' };
    const text = String(rawInput || '').trim();
    const lower = text.toLowerCase();
    try {
      const key = this.keyFor(sessionId);
      if (lower === 'analyze' || lower === 'analyse' || text === '分析') {
        const outcome = hooks.analyze ? hooks.analyze(sessionId) : { started: false, message: '当前环境不支持更新进度' };
        return outcome.started ? { kind: 'success', text: '已开始更新进度，完成后会在卡片和右侧“进度”卡片里显示' } : { kind: 'error', text: outcome.message || '没有开始更新进度' };
      }
      this.store.reloadIfModified();
      const current = this.store.data.records?.[key];
      const revision = current?.revision ?? 0;
      const save = record => {
        const response = this.performAction({ sessionId, action: 'update', payload: { expectedRevision: revision, record } });
        if (response.status !== 200) throw new Error(response.body.error);
      };
      if (lower === 'clear' || lower === 'reset' || text === '清除' || text === '清空') {
        const response = this.performAction({ sessionId, action: 'clear', payload: { expectedRevision: revision } });
        if (response.status !== 200) throw new Error(response.body.error);
        return { kind: 'success', text: '已清除当前会话的进度与事项记录' };
      }
      const percent = text.match(/^(\d{1,3})%?$/);
      const states = ['done', 'completed', 'unfinished', 'unstarted'];
      const currentProgress = typeof current?.progress === 'number' ? current.progress : 50;
      if (percent || states.includes(lower)) {
        let state;
        let progress;
        if (percent) {
          progress = Math.max(0, Math.min(100, Number(percent[1])));
          state = progress === 0 ? 'unstarted' : progress === 100 ? 'completed' : 'unfinished';
        } else {
          state = lower === 'done' ? 'completed' : lower;
          progress = state === 'unstarted' ? 0 : state === 'completed' ? 100 : (currentProgress || 50);
        }
        save({ state, progress, note: current?.note || '' });
      } else if (/^(?:note|备注)\s+/i.test(text)) {
        const note = text.replace(/^(?:note|备注)\s+/i, '').slice(0, 4000);
        const state = current?.state && current.state !== 'unstarted' ? current.state : 'unfinished';
        save({ state, progress: current?.state && current.state !== 'unstarted' ? currentProgress : 50, note });
      } else if (text && !['show', 'status', '查看', '状态'].includes(lower)) {
        // Free text goes to the model with the skill (the host forwards it); reaching here means a host without forwarding.
        // Never store it as the note: that silently overwrote the user's note with an instruction.
        return { kind: 'error', text: `看不懂“${text.slice(0, 40)}”：可用 analyze、0-100、done、clear、note 备注；想让模型处理，请直接在对话里说` };
      }
      const session = this.sidebarSession(sessionId);
      return { kind: 'success', text: session.progress === null ? '当前会话还没有进度记录' : `当前进度 ${session.progress}%，已完成 ${session.completedTasks} / ${session.totalTasks} 项` };
    } catch (error) {
      return { kind: 'error', text: error?.message || '执行 /things 失败' };
    }
  }

  /** /api/locate: tasks carry no message source in this host, so there is nothing to jump to. */
  locate({ sessionId } = {}) {
    if (!String(sessionId || '').trim()) return ok({ located: false });
    return ok({ located: false, reason: 'unsupported', message: 'OKtaMind 暂不支持从任务跳转到会话中的原消息' });
  }

  _failure(error, defaultStatus) {
    const info = errorDetails(error, 'HOST_UNAVAILABLE', LANG);
    const status = error?.code === 'REVISION_CONFLICT' ? 409 : defaultStatus;
    return fail(status, error?.message || info.message, info);
  }

  /** One row-mark item per session that has progress; null when the session has none (or it was cleared). */
  summaryItem(key) {
    const projection = this.store.readSessionProjection(key);
    const record = projection.record;
    if (!record?.state) return null;
    const sessionId = this.sessionIdFromKey(key);
    const ledger = projection.analysis?.ledger || null;
    const tasks = ledger ? (projection.activeTasks || []) : [];
    return {
      sessionId,
      state: record.state,
      progress: typeof record.progress === 'number' ? record.progress : (typeof ledger?.percent === 'number' ? ledger.percent : null),
      revision: record.revision ?? 0,
      updatedAt: record.updatedAt ?? null,
      totalTasks: tasks.length || ledger?.totalTasks || 0,
      completedTasks: ledger?.completedTasks ?? tasks.filter(task => task.status === 'done').length,
      note: record.note ? String(record.note).slice(0, 120) : '',
    };
  }

  /** watch: every session that has progress, plus the ledger revision; also takes the baseline for change detection. */
  summary() {
    this.store.reloadIfModified();
    const items = {};
    for (const key of Object.keys(this.store.data.records || {})) {
      if (!this.store.validKey(key)) continue;
      const item = this.summaryItem(key);
      if (item) items[item.sessionId] = item;
    }
    this._baseline();
    return { version: 1, revision: this.store.data.revision || 0, lang: LANG, items };
  }

  _signature(key) {
    const data = this.store.data;
    const timeline = (data.timeline || []).filter(item => item.key === key)
      .map(item => [item.actionSequence, item.status, item.stage, item.finishedAt || null]);
    return crypto.createHash('sha1').update(JSON.stringify([data.records?.[key] || null, data.analysis?.[key] || null, timeline])).digest('base64');
  }

  /** Every session the ledger knows anything about: a mark, an analysis result, or just a run (a failed first run leaves only that). */
  _knownKeys() {
    const data = this.store.data;
    return new Set([...Object.keys(data.records || {}), ...Object.keys(data.analysis || {}), ...(data.timeline || []).map(item => item.key)]);
  }

  _baseline() {
    for (const key of this._knownKeys()) if (this.store.validKey(key)) this.signatures.set(key, this._signature(key));
    this.baselined = true;
  }

  /**
   * Re-read the ledger if it changed on disk and report which sessions changed since the last call.
   * Returns [] on the first call after construction (that only takes the baseline).
   * @returns {Array<{ sessionId: string, key: string, item: object | null }>}
   */
  refresh() {
    this.store.reloadIfModified();
    if (!this.baselined) { this._baseline(); return []; }
    const keys = new Set([...this._knownKeys(), ...this.signatures.keys()]);
    const changed = [];
    for (const key of keys) {
      if (!this.store.validKey(key)) continue;
      const signature = this._signature(key);
      if (this.signatures.get(key) === signature) continue;
      this.signatures.set(key, signature);
      changed.push({ sessionId: this.sessionIdFromKey(key), key, item: this.summaryItem(key) });
    }
    return changed;
  }
}

module.exports = { OktamindProgressService, MAX_SESSION_ID_LENGTH };
