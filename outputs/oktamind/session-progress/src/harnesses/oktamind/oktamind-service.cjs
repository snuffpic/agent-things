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

const MAX_SESSION_ID_LENGTH = 400;
const MAX_TITLE_LENGTH = 200;

const ok = body => ({ status: 200, body });
const fail = (status, error, errorInfo) => ({ status, body: errorInfo ? { error, errorInfo } : { error } });

class OktamindProgressService {
  /** @param {{ dataDir: string, version?: string }} options */
  constructor({ dataDir, version = '' } = {}) {
    if (typeof dataDir !== 'string' || !path.isAbsolute(dataDir)) throw new TypeError('OktamindProgressService needs an absolute dataDir');
    this.stateFile = path.join(dataDir, LEDGER_FILE);
    this.version = version;
    this.store = new ManualStatusStore(this.stateFile, { lang: LANG });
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
    // analyze: there is no analysis service here, the sidebar's update button asks the model through the composer instead.
    return { read: true, save: true, clear: true, analyze: false, watch: true, locate: false, update: false };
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
      analyzing: false,
      analysisStatus: view.analysis,
      projectGit: null,
      capabilities: view.capabilities,
    };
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
        // Nothing runs here: the page turns this into a request the user sends to the model in the composer.
        return ok({ ok: true, started: false, delegated: 'composer', session: this.sidebarSession(id, { title: payload?.title }) });
      }
      throw progressError('INVALID_ARGUMENT', '未知操作', false, LANG);
    } catch (error) {
      return this._failure(error, 400);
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

  _baseline() {
    for (const key of Object.keys(this.store.data.records || {})) if (this.store.validKey(key)) this.signatures.set(key, this._signature(key));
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
    const keys = new Set([...Object.keys(this.store.data.records || {}), ...this.signatures.keys()]);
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
