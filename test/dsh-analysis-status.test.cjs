'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');

const { DshService } = require('../src/harnesses/deepseek/dsh-service.cjs');
const { runDshAnalysis, diagnosticHint } = require('../src/harnesses/deepseek/dsh-runner.cjs');
const { createErrorDetailLog, redactErrorText } = require('../src/analysis-log.cjs');

const SIDEBAR = path.join(__dirname, '../src/plugins/things/sidecars/things_board/index.html');
const CARD = path.join(__dirname, '../src/antigravity-card.cjs');

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-analysis-status-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('sidebar shows a readable string error for a failed analysis instead of [object Object]', async t => {
  const dir = tempDir(t);
  const svc = new DshService({
    stateFile: path.join(dir, 'manual-state.json'),
    inspectGitFn: async () => ({ status: 'checked', hasRepository: false, hasRemote: false }),
  });
  await svc.start({ enableBridge: false });
  t.after(() => svc.stop());

  const id = 's-failed';
  const key = svc.keyForSession(id);
  const seq = svc.store.beginAnalysis(key, null);
  svc.store.finishAnalysis(key, seq, {
    error: '分析失败：模型返回了空响应',
    errorCode: 'ANALYSIS_FAILED',
  });

  // The shared session view keeps its structured public error object.
  const payload = await svc.sessionPayload(id, { lang: 'zh', includeGit: false });
  assert.equal(payload.session.analysis.status, 'failed');
  assert.equal(typeof payload.session.analysis.error, 'object');
  assert.equal(payload.session.analysis.error.code, 'ANALYSIS_FAILED');

  // The sidebar receives a display-ready string and never concatenates an object.
  const status = payload.sidebarSession.analysisStatus;
  assert.equal(status.status, 'failed');
  assert.equal(typeof status.error, 'string');
  assert.equal(status.error, '分析失败：模型返回了空响应');
  assert.ok(!String(status.error).includes('[object Object]'));

  // The session summary (used by rings / list) now reads the timeline array, not missing fields.
  const item = svc.buildSessionSummaryItem(key, id, 'zh');
  assert.ok(item, 'a session with a failed analysis but no manual record must still produce a summary item');
  assert.equal(item.analysisStatus, 'failed');
  assert.equal(item.analysisError, '分析失败：模型返回了空响应');
  assert.equal(item.analyzing, false);
});

test('session summary reports pending analysis and stage from timeline array', async t => {
  const dir = tempDir(t);
  const svc = new DshService({
    stateFile: path.join(dir, 'manual-state.json'),
    inspectGitFn: async () => ({ status: 'checked', hasRepository: false, hasRemote: false }),
  });
  await svc.start({ enableBridge: false });
  t.after(() => svc.stop());

  const id = 's-running';
  const key = svc.keyForSession(id);
  const seq = svc.store.beginAnalysis(key, null);
  svc.store.updateAnalysis(key, seq, { stage: 'reading' });
  const item = svc.buildSessionSummaryItem(key, id, 'zh');
  assert.ok(item);
  assert.equal(item.analyzing, true);
  assert.equal(item.analysisStatus, 'pending');
  assert.equal(item.analysisStage, 'reading');
  assert.equal(item.analysisError, null);
  const payload = await svc.sessionPayload(id, { lang: 'zh', includeGit: false });
  assert.equal(payload.analyzing, true);
  assert.equal(payload.sidebarSession.analysisStatus.status, 'pending');
});

test('runner records the raw model failure to the local error detail log', async t => {
  const dir = tempDir(t);
  const file = path.join(dir, 'analysis-errors.log');
  const log = createErrorDetailLog(file);
  const seen = [];
  const raw = 'The model returned an empty response without content blocks';
  const llm = {
    listProviders: () => [{ id: 'deepseek', name: 'DeepSeek' }],
    listModels: async () => [{ id: 'deepseek-chat' }],
    prepareCall: async config => ({
      config: { ...config },
      stream: async function* () {
        yield { type: 'finish', reason: { kind: 'error', failure: { code: 'EMPTY_RESPONSE', message: raw } } };
      },
    }),
  };
  await assert.rejects(() => runDshAnalysis({
    ctx: { llm },
    input: { events: [] },
    prompt: 'p',
    schema: {},
    sessionRoute: { provider: 'deepseek', model: 'deepseek-chat' },
    lang: 'zh',
    rawErrorLog: fields => { seen.push(fields); log(fields); },
  }), /模型返回了空响应/);

  assert.equal(seen.length, 1);
  const record = JSON.parse(fs.readFileSync(file, 'utf8').trim().split('\n')[0]);
  assert.equal(record.code, 'EMPTY_RESPONSE');
  assert.equal(record.diagnostic, 'other');
  assert.match(record.message, /empty response/);
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
});

test('error detail log redacts credentials and stays bounded', t => {
  const dir = tempDir(t);
  const file = path.join(dir, 'errors.log');
  const log = createErrorDetailLog(file, { maxBytes: 600, backups: 2 });
  for (let i = 0; i < 10; i++) log({ event: 'model.output.failed', message: `Bearer secret-token-${i} api_key="sk-${i}" ` + 'x'.repeat(120) });
  assert.ok(fs.statSync(file).size <= 600);
  const text = fs.readFileSync(file, 'utf8');
  assert.doesNotMatch(text, /secret-token|sk-\d/);
  assert.match(text, /\[REDACTED\]/);
  assert.doesNotMatch(redactErrorText('Authorization: Bearer abc.def'), /abc\.def/);
});

test('sidebar HTML and Antigravity card format object, string and empty errors without [object Object]', () => {
  const sandbox = {};
  for (const [label, file] of [['sidebar', SIDEBAR], ['card', CARD]]) {
    const src = fs.readFileSync(file, 'utf8');
    const match = src.match(/function describeAnalysisError\(error\) \{[\s\S]*?\n    \}/);
    assert.ok(match, `${label} must define describeAnalysisError`);
    const fn = vm.runInNewContext(`(${match[0].replace(/^function describeAnalysisError/, 'function')})`, sandbox);
    assert.equal(fn({ code: 'ANALYSIS_FAILED', message: '真实原因' }), '真实原因');
    assert.equal(fn('已经是字符串'), '已经是字符串');
    assert.equal(fn({ message: undefined, code: 'ANALYSIS_FAILED' }), 'ANALYSIS_FAILED');
    assert.equal(fn(null), '');
    assert.ok(!fn({ retryable: true }).includes('[object Object]'));
    assert.match(src, /describeAnalysisError\(analysisStatus\.error\)/);
  }
});

test('diagnostic hints recognise DSH LLM failure codes', () => {
  assert.match(diagnosticHint('EMPTY_RESPONSE', 'zh'), /空响应/);
  assert.match(diagnosticHint('ACCOUNT_SIGN_IN_REQUIRED', 'en'), /Authentication/);
  assert.match(diagnosticHint('CONTEXT_WINDOW_EXCEEDED', 'zh'), /上下文/);
});
