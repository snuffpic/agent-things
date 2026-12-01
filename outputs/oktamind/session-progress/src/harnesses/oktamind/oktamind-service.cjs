'use strict';
// Host-half service of the OKtaMind plugin: reads and writes the same ledger file the MCP server writes
// (<PLUGIN_DATA>/progress-ledger.json), and turns it into what the shared progress sidebar and the session-row marks need.
//
// The sidebar was written against four endpoints (/api/session, /api/action, /api/locate, /api/ticket) plus an event stream.
// Here those become plain methods that return `{ status, body }` envelopes (so the page side can answer fetch() with them)
// and a change detector that says which sessions changed since the last look.
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { ManualStatusStore } = require('../../manual-status-store.cjs');
const { sessionView } = require('../../session-view.cjs');
const { progressError, errorDetails } = require('../../progress-error.cjs');
const { LEDGER_FILE, LANG, inspectWorkspaceGit } = require('./oktamind-adapter.cjs');
const { mergeAnalysis } = require('../../analysis-ledger.cjs');
const { requireGitRemote } = require('../../analysis-git.cjs');
const { AnalysisFailure, parseAnalysisText, normalizeDelta } = require('./oktamind-analysis.cjs');

const MAX_SESSION_ID_LENGTH = 400;
const MAX_TITLE_LENGTH = 200;
const NPM_REGISTRY = 'https://registry.npmjs.org';
const NPM_PACKAGE_NAME = 'agent-things';
const UPDATE_CHECK_FILE = 'npm-version-check.json';
const UPDATE_CHECK_INTERVAL_MS = 3600000;
const MANUAL_UPGRADE_HINT = '请在 OKtaMind 插件管理中通过 npm 更新 agent-things';

const ok = body => ({ status: 200, body });
const fail = (status, error, errorInfo) => ({ status, body: errorInfo ? { error, errorInfo } : { error } });

function parseStableVersion(value) {
  if (typeof value !== 'string' || !/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:\+[\da-zA-Z.-]+)?$/.test(value)) return null;
  return value.split('+')[0].split('.').map(BigInt);
}

function isNewerVersion(candidate, current) {
  const next = parseStableVersion(candidate);
  const old = parseStableVersion(current);
  if (!next || !old) throw new Error(`版本号不是稳定版本：${candidate}`);
  for (let i = 0; i < 3; i += 1) if (next[i] !== old[i]) return next[i] > old[i];
  return false;
}

class OktamindProgressService {
  /** @param {{ dataDir: string, version?: string, analyzeAvailable?: boolean, workspacePath?: (id: string) => string | null | undefined, fetchImpl?: typeof fetch, checkIntervalMs?: number }} options */
  constructor({ dataDir, version = '', analyzeAvailable = false, workspacePath, fetchImpl, checkIntervalMs = UPDATE_CHECK_INTERVAL_MS } = {}) {
    if (typeof dataDir !== 'string' || !path.isAbsolute(dataDir)) throw new TypeError('OktamindProgressService needs an absolute dataDir');
    this.dataDir = dataDir;
    this.stateFile = path.join(dataDir, LEDGER_FILE);
    this.updateCheckFile = path.join(dataDir, UPDATE_CHECK_FILE);
    this.version = version;
    this.analyzeAvailable = analyzeAvailable;
    this.workspacePath = workspacePath;
    this.fetchImpl = typeof fetchImpl === 'function' ? fetchImpl : (...args) => globalThis.fetch(...args);
    this.checkIntervalMs = checkIntervalMs;
    this._updateChecking = null;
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

  async projectGit(sessionId) {
    this.keyFor(sessionId);
    return inspectWorkspaceGit(this.workspacePath?.(sessionId));
  }

  _capabilities() {
    // analyze: the host half asks a side model (ctx.sideAsk) and writes the answer into the ledger.
    return { read: true, save: true, clear: true, analyze: this.analyzeAvailable, watch: true, locate: false, update: false };
  }

  /** What the sidebar renders for one session (same shape the other hosts give it as `sidebarSession`). */
  sidebarSession(rawId, { title = '', projectGit = null } = {}) {
    this.store.reloadIfModified();
    const sessionId = String(rawId).trim();
    const key = this.keyFor(sessionId);
    const projection = this.store.readSessionProjection(key);
    const view = sessionView(this.store, key, { projectGit, capabilities: this._capabilities(), projection, lang: LANG });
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
      projectGit,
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
  async getSession(rawId, { title = '' } = {}) {
    try {
      if (!String(rawId || '').trim()) return ok({ ok: true, lang: LANG, session: null, title: '' });
      const session = this.sidebarSession(rawId, { title, projectGit: await this.projectGit(rawId.trim()) });
      return ok({ ok: true, lang: LANG, session, title: session.title || '' });
    } catch (error) {
      return this._failure(error, 500);
    }
  }

  _readUpdateCache(currentVersion) {
    try {
      if (!fs.existsSync(this.updateCheckFile)) return null;
      const parsed = JSON.parse(fs.readFileSync(this.updateCheckFile, 'utf8'));
      return parsed?.currentVersion === currentVersion ? parsed : null;
    } catch {
      return null;
    }
  }

  _writeUpdateCache(value) {
    try {
      fs.mkdirSync(this.dataDir, { recursive: true, mode: 0o700 });
      const temporary = `${this.updateCheckFile}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
      fs.writeFileSync(temporary, JSON.stringify(value, null, 2) + '\n', { mode: 0o600 });
      fs.renameSync(temporary, this.updateCheckFile);
    } catch { /* Non-fatal: cache write failure must not block version reporting. */ }
  }

  async _fetchLatestRelease(currentVersion) {
    const response = await this.fetchImpl(`${NPM_REGISTRY}/${encodeURIComponent(NPM_PACKAGE_NAME)}/latest`, {
      signal: AbortSignal.timeout(10000),
      redirect: 'error',
    });
    if (response.status === 404) throw new Error('npm 上尚未发布此安装包');
    if (!response.ok) throw new Error(`npm 版本检查失败（HTTP ${response.status}）`);
    const release = await response.json();
    if (release?.name !== NPM_PACKAGE_NAME) throw new Error('npm 返回的安装包名称不匹配');
    const available = isNewerVersion(release.version, currentVersion);
    return {
      currentVersion,
      latestVersion: release.version,
      available,
      checkedAt: new Date().toISOString(),
    };
  }

  /** Checks npm registry for newer versions with a 1-hour cache; never performs automatic self-upgrade. */
  async getUpdateInfo({ force = false } = {}) {
    const currentVersion = typeof this.version === 'string' ? this.version.trim() : '';
    if (!parseStableVersion(currentVersion)) {
      return {
        currentVersion,
        latestVersion: null,
        available: false,
        checkedAt: null,
        attemptedAt: null,
        checkError: null,
        canUpgrade: false,
        unsupported: true,
        command: '',
        manualHint: '',
        update: null,
      };
    }
    let cached = this._readUpdateCache(currentVersion);
    const attemptedAtMs = cached?.attemptedAt ? Date.parse(cached.attemptedAt) : NaN;
    const stale = !cached || !Number.isFinite(attemptedAtMs) || Date.now() - attemptedAtMs >= this.checkIntervalMs;
    if (force || stale) {
      if (!this._updateChecking) {
        this._updateChecking = (async () => {
          const attemptedAt = new Date().toISOString();
          let result;
          try {
            const info = await this._fetchLatestRelease(currentVersion);
            result = { ...info, attemptedAt, checkError: null };
          } catch (error) {
            result = {
              ...(cached || {}),
              currentVersion,
              latestVersion: cached?.latestVersion || null,
              available: Boolean(cached?.available),
              checkedAt: cached?.checkedAt || null,
              attemptedAt,
              checkError: error?.message || '检查更新失败',
            };
          }
          this._writeUpdateCache(result);
          return result;
        })().finally(() => { this._updateChecking = null; });
      }
      cached = await this._updateChecking;
    }
    return {
      currentVersion,
      latestVersion: cached?.latestVersion || null,
      available: Boolean(cached?.available),
      checkedAt: cached?.checkedAt || null,
      attemptedAt: cached?.attemptedAt || null,
      checkError: cached?.checkError || null,
      canUpgrade: false,
      unsupported: false,
      command: MANUAL_UPGRADE_HINT,
      manualHint: MANUAL_UPGRADE_HINT,
      update: null,
    };
  }

  /** /api/action */
  async performAction({ sessionId, action, payload = {} } = {}) {
    try {
      if (action === 'app-update-info' || action === 'app-update-start') {
        const updateInfo = await this.getUpdateInfo({ force: action === 'app-update-info' && payload?.force === true });
        return ok({ updateInfo });
      }
      if (!String(sessionId || '').trim()) return fail(400, '请先打开或选择一个会话');
      const id = String(sessionId).trim();
      const key = this.keyFor(id);
      if (action === 'update' || action === 'save') {
        const record = payload?.record;
        const projectGit = record?.state === 'pushed' ? await this.projectGit(id) : null;
        if (projectGit) requireGitRemote(projectGit, LANG);
        this.store.reloadIfModified();
        const current = this.store.data.records?.[key];
        const expectedRevision = Number.isInteger(payload?.expectedRevision) ? payload.expectedRevision : (current?.revision ?? 0);
        if (record === null) this.store.update({ key, expectedRevision, record: null });
        else this.store.update({ key, expectedRevision, record, projectPath: projectGit?.projectPath });
        return ok({ ok: true, session: this.sidebarSession(id, { title: payload?.title, projectGit }) });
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
  async completeAnalysis(rawId, { sequence, text }) {
    const key = this.keyFor(rawId);
    const projectGit = await this.projectGit(rawId);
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
      return this.store.finishAnalysis(key, sequence, {
        ledger, sources, checkpoint: analysis?.checkpoint, boundary: null,
        projectGit,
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
  async cardRpc(message = {}) {
    const requestId = typeof message.requestId === 'string' ? message.requestId : '';
    try {
      const type = message.type;
      if (type === 'list' || type === 'panel-event' || type === 'cancel-request' || type === 'open-pane') return { requestId, ok: true, lang: LANG };
      if (type === 'app-update-info' || type === 'app-update-start') {
        const updateInfo = await this.getUpdateInfo({ force: type === 'app-update-info' && message.force === true });
        return { requestId, updateInfo, lang: LANG };
      }
      const sessionId = this.sessionIdFromKey(typeof message.key === 'string' ? message.key : '');
      if (type === 'project-git') return { requestId, projectGit: await this.projectGit(sessionId), lang: LANG };
      if (type === 'locate-source') throw progressError('CAPABILITY_UNAVAILABLE', 'OKtaMind 暂不支持从任务跳转到会话中的原消息', false, LANG);
      if (type === 'update' || type === 'clear') {
        const response = await this.performAction({ sessionId, action: type, payload: type === 'update' ? { expectedRevision: message.expectedRevision, record: message.record } : { expectedRevision: message.expectedRevision } });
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
   * The bare `/things` command: the page shows the card from the ledger, this only answers with a one-line summary.
   * A sentence after it is sent to the model by the host (forward); one that reaches here came from a host without
   * forwarding, and is never stored (saving it as the note once overwrote the user's note with an instruction).
   */
  handleCommand(rawSessionId, rawInput = '') {
    const sessionId = typeof rawSessionId === 'string' ? rawSessionId.trim() : '';
    if (!sessionId) return { kind: 'error', text: '请先打开一个会话再使用 /things' };
    const text = String(rawInput || '').trim();
    if (text) return { kind: 'error', text: '这句话没有发给模型，请直接在对话里再说一次' };
    try {
      this.store.reloadIfModified();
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
