'use strict';
// 2026-12-03：update_session_tasks 的参数校验失败被报成「宿主连接不可用，请检查插件状态」。
// 校验错误没有错误码 → HTTP 服务端兜底成 HOST_UNAVAILABLE → 客户端用该码的通用文案盖掉了真实原因。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { ManualStatusStore } = require('../src/manual-status-store.cjs');
const { startProgressHttp, requestProgressHttp } = require('../src/local-progress-http.cjs');
const { errorDetails } = require('../src/progress-error.cjs');

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'things-error-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const store = new ManualStatusStore(path.join(dir, 'state.json'));
  return { store, key: store.resolveKey('error-reporting') };
}
const badDelta = { summary: '目标', tasks: [{ knownTaskId: null, title: '第一项', summary: 42, status: 'todo' }], removedTaskIds: [] };

test('a rejected task delta carries INVALID_ARGUMENT and names the task', t => {
  const { store, key } = fixture(t);
  assert.throws(() => store.applyTaskDelta({ key, expectedRevision: 0, delta: badDelta }), error => {
    assert.equal(error.code, 'INVALID_ARGUMENT');
    assert.match(error.message, /第 1 项任务“第一项”的短总结无效/);
    const info = errorDetails(error, 'INTERNAL_ERROR', 'zh');
    assert.equal(info.code, 'INVALID_ARGUMENT');
    assert.equal(info.message, error.message, '分类后的错误保留原因');
    return true;
  });
});

test('the real reason survives the local HTTP round trip', async t => {
  const { store, key } = fixture(t);
  const service = await startProgressHttp({ port: 0, stateFile: store.file, handle: async (_method, route) => {
    if (route === '/tasks') return store.applyTaskDelta({ key, expectedRevision: 0, delta: badDelta });
    if (route === '/boom') throw new Error('internal detail /Users/someone/secret');
    return {};
  } });
  t.after(() => service.close());
  await assert.rejects(requestProgressHttp(store.file, '/tasks', {}), error => {
    assert.equal(error.code, 'INVALID_ARGUMENT');
    assert.match(error.message, /短总结无效/);
    assert.doesNotMatch(error.message, /宿主连接不可用/);
    return true;
  });
  // 未分类的服务端异常：报内部错误、不冒充连接问题，也不外泄原始文本
  await assert.rejects(requestProgressHttp(store.file, '/boom', {}), error => {
    assert.equal(error.code, 'INTERNAL_ERROR');
    assert.doesNotMatch(error.message, /secret|宿主连接不可用/);
    return true;
  });
});

test('only real connection failures are reported as host unavailable', () => {
  assert.equal(errorDetails(Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' }), 'INTERNAL_ERROR', 'zh').code, 'HOST_UNAVAILABLE');
  assert.equal(errorDetails(Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNREFUSED' } }), 'INTERNAL_ERROR', 'zh').code, 'HOST_UNAVAILABLE');
  assert.equal(errorDetails(new Error('anything else'), 'INTERNAL_ERROR', 'zh').code, 'INTERNAL_ERROR');
});
