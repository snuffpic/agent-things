'use strict';
// The host half's side of the six OKtaMind parity features: the /things command (contract H4), "更新进度" through ctx.sideAsk (H1),
// the model setting, the compact card's messages, and the change announcements that feed rings, panels and cards.
// The host services are stand-ins (test/oktamind-support.cjs fakeHostContext): they record what the plugin asked for, so the
// assertions are about what crosses the boundary (arguments, user action, model) and about what lands in the ledger.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const { buildPlugin, startMcp, tempDir, fakeHostContext, waitFor } = require('./oktamind-support.cjs');

const plugin = buildPlugin();
test.after(() => plugin.cleanup());

const entryPath = path.join(plugin.pluginDir, 'src/harnesses/oktamind/oktamind-host.cjs');
function startHost(dataDir = tempDir('at-parity-data-')) {
  const host = fakeHostContext({ dataDir });
  delete require.cache[entryPath];
  require(entryPath).apply(host.ctx);
  return { host, dataDir, cleanup() { host.dispose(); fs.rmSync(dataDir, { recursive: true, force: true }); } };
}
const answer = (value, modelId = 'model-a') => ({ text: typeof value === 'string' ? value : JSON.stringify(value), modelId });
const newTask = (title, status = 'todo') => ({ knownTaskId: null, title, summary: title, status });
const deferred = () => { let resolve; let reject; const promise = new Promise((a, b) => { resolve = a; reject = b; }); return { promise, resolve, reject }; };
/** The session once no run is pending any more (the run was started by an awaited call, so "pending" is already in the ledger). */
async function idleSession(host, id) {
  const deadline = Date.now() + 5000;
  for (;;) {
    const session = (await host.call('getSession', { sessionId: id })).body.session;
    if (!session.analyzing) return session;
    if (Date.now() > deadline) throw new Error('the run never finished');
    await new Promise(resolve => setTimeout(resolve, 15));
  }
}
const sideAskError = (code, message = code) => Object.assign(new Error(message), { code });

test('/things is registered as a view command with an argument hint and no model call', async () => {
  const { host, cleanup } = startHost();
  try {
    await waitFor(() => host.commands.get('things'));
    const command = host.commands.get('things');
    assert.equal(command.view, true, 'contract H4: the host renders it as a node, not as a message to the model');
    assert.equal(typeof command.input.hint, 'string');
    assert.ok(command.input.hint.includes('analyze'));
    assert.ok(!/[。.]$/.test(command.description), 'guidance text has no full stop at the end');
    const shown = await host.runCommand('things', '', 's1');
    assert.equal(shown.kind, 'success');
    assert.equal(host.sideAsk.calls.length, 0, 'showing the card never asks a model');
    assert.equal(host.events.length, 0, 'and writes nothing');
  } finally { cleanup(); }
});

test('/things arguments: 0-100, done, note, clear and unknown words behave like the DSH adapter', async () => {
  const { host, cleanup } = startHost();
  try {
    await waitFor(() => host.commands.get('things'));
    const read = async () => (await host.call('getSession', { sessionId: 's1' })).body.session;
    assert.equal((await host.runCommand('things', '', 's1')).text, '当前会话还没有进度记录');

    const forty = await host.runCommand('things', '40', 's1');
    assert.equal(forty.kind, 'success');
    let session = await read();
    assert.deepEqual([session.state, session.progress], ['unfinished', 40]);
    assert.match(forty.text, /40%/);

    await host.runCommand('things', '75%', 's1');
    assert.equal((await read()).progress, 75, 'a trailing percent sign is accepted');

    await host.runCommand('things', 'note 先把登录页做完', 's1');
    session = await read();
    assert.equal(session.note, '先把登录页做完', 'a leading "note" is not part of the text');
    assert.equal(session.progress, 75, 'and does not move the progress');

    // Free text is the model's job (OKtaMind forwards it with the skill); a host without forwarding gets a hint, never a clobbered note
    const free = await host.runCommand('things', '更新一下最新进度', 's1');
    assert.equal(free.kind, 'error');
    assert.match(free.text, /note 备注/);
    assert.equal((await read()).note, '先把登录页做完', 'free text does not overwrite the note');

    await host.runCommand('things', '备注 加上验证码', 's1');
    assert.equal((await read()).note, '加上验证码', 'the Chinese prefix works too');

    await host.runCommand('things', 'done', 's1');
    session = await read();
    assert.deepEqual([session.state, session.progress], ['completed', 100]);

    await host.runCommand('things', '0', 's1');
    assert.deepEqual([(await read()).state, (await read()).progress], ['unstarted', 0]);

    await host.runCommand('things', '120', 's1');
    assert.equal((await read()).progress, 100, 'out of range is clamped');

    const cleared = await host.runCommand('things', 'clear', 's1');
    assert.equal(cleared.kind, 'success');
    session = await read();
    assert.deepEqual([session.state, session.progress], ['unstarted', null]);

    assert.equal((await host.runCommand('things', '40', null)).kind, 'error', 'a command needs a session');
    assert.ok(host.take('summary').length >= 1, 'writes made by the command reach the row rings');
    assert.equal(host.sideAsk.calls.length, 0);
  } finally { cleanup(); }
});

test('/things forwards free text: the local pattern covers exactly the arguments the handler runs locally', async () => {
  const { host, cleanup } = startHost();
  try {
    await waitFor(() => host.commands.get('things'));
    const { forward } = host.commands.get('things');
    assert.equal(forward.skill, 'session-progress', 'the forwarded line carries this plugin\'s own skill');
    // OKtaMind anchors the pattern and matches the trimmed argument case-insensitively
    const local = new RegExp(`^(?:${forward.local})$`, 'iu');
    for (const args of ['', 'show', '状态', 'analyze', 'ANALYSE', '分析', 'clear', '清空', '40', '75%', '120', 'done', 'unstarted', 'note 明天继续', '备注 x']) {
      assert.equal(local.test(args), true, `runs locally: "${args}"`);
    }
    for (const args of ['更新一下最新进度', 'note', 'done 了吗', '1234', '40 个任务', '看看还剩什么']) {
      assert.equal(local.test(args), false, `goes to the model: "${args}"`);
      assert.equal((await host.runCommand('things', args, 's1')).kind, 'error', `and the handler would not accept it either: "${args}"`);
    }
    assert.ok(!/[。.]$/.test(host.commands.get('things').input.hint), 'guidance text has no full stop at the end');
  } finally { cleanup(); }
});

test('/things analyze starts the update with the command\'s user action and says so; the card shows the rest', async () => {
  const { host, cleanup } = startHost();
  try {
    await waitFor(() => host.commands.get('things'));
    host.sideAsk.reply = () => answer({ summary: '做登录页', tasks: [newTask('实现登录页', 'done'), newTask('接入验证码')], removedTaskIds: [] });
    const result = await host.runCommand('things', 'analyze', 's-cmd', 'ua-command');
    assert.equal(result.kind, 'success');
    assert.match(result.text, /已开始更新进度/);
    assert.equal(host.sideAsk.calls.length, 1);
    assert.equal(host.sideAsk.calls[0].userAction, 'ua-command');
    assert.equal(host.sideAsk.calls[0].sessionId, 's-cmd');
    await waitFor(() => host.take('session').some(event => event.payload.session.tasks.length === 2));
    assert.equal((await host.call('getSession', { sessionId: 's-cmd' })).body.session.progress, 50);

    host.sideAsk.startError = sideAskError('USER_ACTION_EXPIRED');
    const refused = await host.runCommand('things', 'analyze', 's-cmd2', 'stale');
    assert.equal(refused.kind, 'error');
    assert.match(refused.text, /已失效/);
  } finally { cleanup(); }
});

test('更新进度: asks the side model with the user action and the background model, then writes the answer the way update_session_tasks does', async () => {
  const { host, dataDir, cleanup } = startHost();
  const mcp = startMcp(plugin.pluginDir, dataDir);
  try {
    await mcp.initialize();
    const gate = deferred();
    host.sideAsk.reply = () => gate.promise;
    const started = await host.call('performAction', { sessionId: 's-a', action: 'analyze', payload: { title: '登录页' } }, 's-a', 'ua-9');
    assert.equal(started.status, 200);
    assert.equal(started.body.started, true);
    assert.equal(started.body.session.analyzing, true, 'the page is told right away that the update is running');
    assert.equal(started.body.session.title, '登录页');

    const call = host.sideAsk.calls[0];
    assert.equal(call.userAction, 'ua-9', 'the user action of the call is passed on (contract H1)');
    assert.equal(call.sessionId, 's-a');
    assert.equal(call.model, 'background', 'default: the host\'s background model chain');
    assert.ok(call.signal instanceof AbortSignal, 'a hard time limit is attached');
    assert.match(call.prompt, /JSON/);
    assert.match(call.prompt, /knownTaskId/);
    const pending = await waitFor(() => host.take('session').find(event => event.payload.session.analyzing));
    assert.equal(pending.sessionId, 's-a', 'every open page of the session sees "更新中"');

    gate.resolve(answer({ summary: '做登录页', tasks: [newTask('实现登录页', 'done'), newTask('接入验证码', 'todo')], removedTaskIds: [] }));
    const finished = await waitFor(() => host.take('session').find(event => !event.payload.session.analyzing && event.payload.session.tasks.length === 2));
    assert.equal(finished.payload.session.progress, 50);
    assert.equal(finished.payload.session.state, 'unfinished');
    assert.equal(finished.payload.session.note, '做登录页');
    assert.equal(finished.payload.session.analysisStatus.status, 'completed');
    assert.equal(host.sideAsk.disposed >= 1, true, 'the side-ask handle is released');
    const summary = host.take('summary').at(-1);
    assert.equal(summary.payload.items['s-a'].progress, 50, 'the row ring is updated');

    // The same ledger revision rule as the MCP tool: what the host half wrote is what the model reads, and the model can continue from it.
    const read = await mcp.call('get_session_progress', {}, 's-a');
    assert.equal(read.isError, false, read.text);
    assert.equal(read.data.tasks.length, 2);
    assert.equal(read.data.revision, finished.payload.session.recordRevision, 'both sides see one revision');
    const first = read.data.tasks.find(item => item.title === '接入验证码');
    const next = await mcp.call('update_session_tasks', { expected_revision: read.data.revision, summary: '全部完成', tasks: [{ knownTaskId: first.id, title: first.title, summary: first.summary, status: 'done' }], removedTaskIds: [] }, 's-a');
    assert.equal(next.isError, false, next.text);
    assert.equal(next.data.progress, 100);
    const stale = await mcp.call('update_session_tasks', { expected_revision: read.data.revision, summary: 'x', tasks: [], removedTaskIds: [] }, 's-a');
    assert.equal(stale.isError, true, 'a write based on the old revision is refused, as for the host half');

    // A second run updates by id instead of duplicating, and can remove a task.
    host.sideAsk.reply = () => answer({ summary: '只剩验收', tasks: [{ knownTaskId: first.id, title: first.title, summary: first.summary, status: 'needs_verification' }, newTask('验收登录页')], removedTaskIds: [read.data.tasks.find(item => item.title === '实现登录页').id] });
    await host.call('performAction', { sessionId: 's-a', action: 'analyze' }, 's-a', 'ua-10');
    const second = await waitFor(() => host.take('session').filter(event => !event.payload.session.analyzing).find(event => event.payload.session.tasks.length === 2 && event.payload.session.tasks.some(item => item.title === '验收登录页')));
    assert.deepEqual(second.payload.session.tasks.map(item => item.title).sort(), ['接入验证码', '验收登录页']);
    assert.ok(host.sideAsk.calls[1].prompt.includes(first.id), 'the second question lists the tasks the ledger already holds, with their ids');
    assert.equal(second.payload.session.recordRevision > finished.payload.session.recordRevision, true);
  } finally { mcp.stop(); cleanup(); }
});

test('更新进度: a manual save made while the model is answering stays; the tasks still land', async () => {
  const { host, cleanup } = startHost();
  try {
    const gate = deferred();
    host.sideAsk.reply = () => gate.promise;
    await host.call('performAction', { sessionId: 's-m', action: 'analyze' }, 's-m');
    const saved = await host.call('performAction', { sessionId: 's-m', action: 'update', payload: { expectedRevision: 0, record: { state: 'unfinished', progress: 70, note: '我手动记的' } } });
    assert.equal(saved.status, 200);
    gate.resolve(answer({ summary: '模型整理的', tasks: [newTask('甲')], removedTaskIds: [] }));
    const done = await waitFor(() => host.take('session').find(event => !event.payload.session.analyzing && event.payload.session.tasks.length === 1));
    assert.equal(done.payload.session.progress, 70, 'the user\'s later mark wins over the older run');
    assert.equal(done.payload.session.note, '我手动记的');
    assert.equal(done.payload.session.tasks.length, 1, 'but the analysed tasks are kept');
  } finally { cleanup(); }
});

test('更新进度: failures are written back where the card and sidebar read them (expired action, unavailable model, unusable answer, busy)', async () => {
  const { host, cleanup } = startHost();
  try {
    // the user action is refused before any model runs
    host.sideAsk.startError = sideAskError('USER_ACTION_EXPIRED', '用户动作凭据已过期');
    const expired = await host.call('performAction', { sessionId: 's-f', action: 'analyze' }, 's-f', 'old');
    assert.equal(expired.status, 200);
    assert.equal(expired.body.started, false);
    assert.equal(expired.body.session.analysisStatus.status, 'failed');
    assert.match(expired.body.session.analysisStatus.error, /已失效/);
    assert.ok(!/凭据/.test(expired.body.session.analysisStatus.error), 'host wording is not shown');
    assert.equal(expired.body.session.analyzing, false, 'nothing is left "updating"');
    assert.equal(host.take('session').at(-1).payload.session.analysisStatus.status, 'failed', 'the open pages hear about it');
    host.sideAsk.startError = null;

    // the host's background chain has nothing online
    host.sideAsk.reply = () => { throw sideAskError('MODEL_UNAVAILABLE'); };
    await host.call('performAction', { sessionId: 's-f', action: 'analyze' }, 's-f');
    let session = await idleSession(host, 's-f');
    assert.equal(session.analysisStatus.status, 'failed');
    assert.match(session.analysisStatus.error, /没有可用的后台模型/);

    // a pinned model that went away says so differently
    await host.call('saveSettings', { mode: 'pinned', agentId: 'agent-gone', label: '旧模型' });
    await host.call('performAction', { sessionId: 's-f', action: 'analyze' }, 's-f');
    assert.match((await idleSession(host, 's-f')).analysisStatus.error, /钉住的分析模型/);
    await host.call('saveSettings', { mode: 'background' });

    // an answer that is not a task list
    host.sideAsk.reply = () => answer('抱歉，我无法完成');
    await host.call('performAction', { sessionId: 's-f', action: 'analyze' }, 's-f');
    session = await idleSession(host, 's-f');
    assert.equal(session.analysisStatus.status, 'failed');
    assert.match(session.analysisStatus.error, /没有按要求返回/);
    assert.equal(session.tasks.length, 0, 'a bad answer writes no tasks');

    // busy: a second request while one is running is refused, the running one finishes
    const gate = deferred();
    host.sideAsk.reply = () => gate.promise;
    const first = await host.call('performAction', { sessionId: 's-b', action: 'analyze' }, 's-b');
    assert.equal(first.body.started, true);
    const second = await host.call('performAction', { sessionId: 's-b', action: 'analyze' }, 's-b');
    assert.equal(second.status, 409);
    assert.match(second.body.error, /正在更新进度/);
    assert.equal(host.sideAsk.calls.filter(call => call.sessionId === 's-b').length, 1, 'no second model call');
    gate.resolve(answer({ summary: 'ok', tasks: [newTask('甲')], removedTaskIds: [] }));
    await waitFor(() => host.take('session').some(event => event.sessionId === 's-b' && !event.payload.session.analyzing && event.payload.session.tasks.length === 1));

    // a good run after a failure clears the failure
    host.sideAsk.reply = () => answer({ summary: '好了', tasks: [newTask('乙')], removedTaskIds: [] });
    await host.call('performAction', { sessionId: 's-f', action: 'analyze' }, 's-f');
    session = await idleSession(host, 's-f');
    assert.equal(session.analysisStatus.status, 'completed');
    assert.equal(session.tasks.length, 1);

    // an action without a session is refused, and the host without a side-ask service says so
    assert.equal((await host.call('performAction', { action: 'analyze' })).status, 400);
  } finally { cleanup(); }
});

test('更新进度: a run that never answers is cut off by the time limit and a model that returns nothing is a failure, not a hang', async () => {
  const { host, cleanup } = startHost();
  try {
    host.sideAsk.reply = () => answer({ summary: '', tasks: [], removedTaskIds: [] });
    await host.call('performAction', { sessionId: 's-e', action: 'analyze' }, 's-e');
    const empty = await idleSession(host, 's-e');
    assert.equal(empty.analysisStatus.status, 'failed');
    assert.match(empty.analysisStatus.error, /没有从对话中整理出事项/);

    const never = new Promise(() => {});
    host.sideAsk.reply = () => never;
    await host.call('performAction', { sessionId: 's-t', action: 'analyze' }, 's-t');
    const signal = host.sideAsk.calls.at(-1).signal;
    assert.equal(signal.aborted, false);
    host.dispose(); // stopping the plugin aborts the runs in flight
    assert.equal(signal.aborted, true);
  } finally { cleanup(); }
});

test('a run left "updating" by a stopped host is closed as failed when the next host starts', async () => {
  const first = startHost();
  const { dataDir } = first;
  try {
    first.host.sideAsk.reply = () => new Promise(() => {});
    await first.host.call('performAction', { sessionId: 's-r', action: 'analyze' }, 's-r');
    assert.equal((await first.host.call('getSession', { sessionId: 's-r' })).body.session.analyzing, true);
    first.host.dispose();
    const second = startHost(dataDir);
    const session = (await second.host.call('getSession', { sessionId: 's-r' })).body.session;
    assert.equal(session.analyzing, false);
    assert.equal(session.analysisStatus.status, 'failed');
    second.host.dispose();
  } finally { fs.rmSync(dataDir, { recursive: true, force: true }); }
});

test('the model setting: defaults to the background chain, pins one model, is stored in the plugin data directory, and is what the next run asks', async () => {
  const { host, dataDir, cleanup } = startHost();
  try {
    host.sideAsk.models = [{ agentId: 'agent-1', label: 'DeepSeek V4 Flash', provider: 'DeepSeek' }, { agentId: 'agent-2', label: 'Qwen 3', provider: 'Qwen' }, { label: 'no id' }];
    const initial = (await host.call('getSettings')).body;
    assert.deepEqual(initial.settings, { mode: 'background', agentId: '', label: '' });
    assert.deepEqual(initial.models.map(item => item.agentId), ['agent-1', 'agent-2'], 'entries without an id are dropped');
    assert.equal(initial.pinnedAvailable, true);
    assert.deepEqual((await host.call('listModels')).body.models.map(item => item.label), ['DeepSeek V4 Flash', 'Qwen 3']);

    const saved = await host.call('saveSettings', { mode: 'pinned', agentId: 'agent-2', label: 'Qwen 3' });
    assert.equal(saved.status, 200);
    assert.deepEqual(saved.body.settings, { mode: 'pinned', agentId: 'agent-2', label: 'Qwen 3' });
    const stored = JSON.parse(fs.readFileSync(path.join(dataDir, 'analysis-settings.json'), 'utf8'));
    assert.deepEqual(stored, { mode: 'pinned', agentId: 'agent-2', label: 'Qwen 3' });

    host.sideAsk.reply = () => answer({ summary: 's', tasks: [newTask('甲')], removedTaskIds: [] }, 'agent-2');
    await host.call('performAction', { sessionId: 's-p', action: 'analyze' }, 's-p', 'ua');
    assert.deepEqual(host.sideAsk.calls.at(-1).model, { agentId: 'agent-2' }, 'a pinned model is passed as { agentId } (contract H1)');
    await waitFor(() => host.take('session').some(event => event.sessionId === 's-p' && event.payload.session.tasks.length === 1));

    // a new host instance (restart) reads the same choice
    const again = startHost(dataDir);
    again.host.sideAsk.models = host.sideAsk.models;
    assert.equal((await again.host.call('getSettings')).body.settings.agentId, 'agent-2');
    again.host.dispose();

    // pinned model no longer offered: still shown as chosen, flagged unavailable
    host.sideAsk.models = [{ agentId: 'agent-1', label: 'DeepSeek V4 Flash', provider: 'DeepSeek' }];
    assert.equal((await host.call('getSettings')).body.pinnedAvailable, false);

    const back = await host.call('saveSettings', { mode: 'background' });
    assert.deepEqual(back.body.settings, { mode: 'background', agentId: '', label: '' });
    host.sideAsk.reply = () => answer({ summary: 's', tasks: [newTask('乙')], removedTaskIds: [] });
    await host.call('performAction', { sessionId: 's-p2', action: 'analyze' }, 's-p2', 'ua');
    assert.equal(host.sideAsk.calls.at(-1).model, 'background');

    assert.equal((await host.call('saveSettings', { mode: 'pinned', agentId: '  ' })).status, 400);
    assert.equal((await host.call('saveSettings', { mode: 'pinned', agentId: 'x'.repeat(500) })).status, 400);
    assert.equal((await host.call('saveSettings', { mode: 'nope' })).status, 400);
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dataDir, 'analysis-settings.json'), 'utf8')), { mode: 'background', agentId: '', label: '' }, 'refused settings change nothing');

    // listing models can fail; the setting is still readable and the failure is explained
    host.sideAsk.listError = new Error('provider down');
    const failed = (await host.call('getSettings')).body;
    assert.equal(failed.models, null);
    assert.match(failed.modelsError, /读取可用模型失败/);
    assert.ok(!failed.modelsError.includes('provider down'), 'the raw error is logged, not shown');
    assert.ok(host.warnings.some(line => /provider down/.test(line)));
  } finally { cleanup(); }
});

test('the compact card: getCard / rpc answer with the view, the history and the card\'s own record; update, clear and analyze go through the same ledger', async () => {
  const { host, cleanup } = startHost();
  try {
    const key = JSON.stringify(['local', 'local:s-c']);
    const empty = (await host.call('getCard', { sessionId: 's-c' })).body;
    assert.equal(empty.key, key);
    assert.equal(empty.session.capabilities.analyze, true, 'the card offers the update button');
    assert.deepEqual(empty.snapshot.records, {});
    assert.equal(empty.lang, 'zh');
    assert.equal((await host.call('getCard', {})).status, 400);

    await host.call('performAction', { sessionId: 'someone-else', action: 'update', payload: { expectedRevision: 0, record: { state: 'unfinished', progress: 10, note: '' } } });
    const updated = (await host.call('rpc', { message: { type: 'update', requestId: 'r1', key, expectedRevision: 0, record: { state: 'unfinished', progress: 30, note: '卡片里改的' } } })).body;
    assert.equal(updated.requestId, 'r1');
    assert.equal(updated.error, undefined);
    assert.deepEqual(Object.keys(updated.snapshot.records), [key], 'the card only gets its own record');
    assert.equal(updated.snapshot.records[key].progress, 30);
    assert.equal(updated.session.record.note, '卡片里改的');
    assert.ok(host.take('summary').length >= 2, 'a save from the card is announced to every ring');

    const conflict = (await host.call('rpc', { message: { type: 'update', requestId: 'r2', key, expectedRevision: 0, record: { state: 'completed', progress: 100, note: '' } } })).body;
    assert.equal(conflict.requestId, 'r2');
    assert.equal(conflict.errorInfo.code, 'REVISION_CONFLICT');

    for (const type of ['list', 'panel-event', 'cancel-request', 'open-pane']) {
      const reply = (await host.call('rpc', { message: { type, requestId: type, key: '' } })).body;
      assert.equal(reply.ok, true, type);
    }
    assert.equal((await host.call('rpc', { message: { type: 'app-update-info', requestId: 'u' } })).body.updateInfo.unsupported, true);
    assert.equal((await host.call('rpc', { message: { type: 'project-git', requestId: 'g', key } })).body.projectGit.hasRepository, false);
    assert.match((await host.call('rpc', { message: { type: 'locate-source', requestId: 'l', key } })).body.error, /暂不支持/);
    assert.ok((await host.call('rpc', { message: { type: 'bogus', requestId: 'b', key } })).body.error);
    assert.equal((await host.call('rpc', { message: { type: 'analysis-state', requestId: 'a', key } })).body.analysisState.timeline.length >= 1, true);

    host.sideAsk.reply = () => new Promise(() => {});
    const analyze = (await host.call('rpc', { message: { type: 'analyze', requestId: 'z', key } }, 's-c', 'ua-card')).body;
    assert.equal(host.sideAsk.calls.at(-1).userAction, 'ua-card', 'the update button of the card carries the user action');
    assert.deepEqual(analyze.snapshot.analyzingKeys, [key], 'the card sees its run as running');
    assert.equal(analyze.error, undefined);
    const busy = (await host.call('rpc', { message: { type: 'analyze', requestId: 'z2', key } }, 's-c', 'ua-card2')).body;
    assert.match(busy.error, /正在更新进度/);

    const cleared = (await host.call('rpc', { message: { type: 'clear', requestId: 'c', key, expectedRevision: updated.session.recordRevision } })).body;
    assert.equal(cleared.error, undefined);
    assert.deepEqual(cleared.snapshot.analyzingKeys, [], 'clearing closes the run');
  } finally { cleanup(); }
});

test('changes are announced to the rings and open pages: a run started, a failure, and the model setting changes nothing in the ledger', async () => {
  const { host, cleanup } = startHost();
  try {
    await host.call('watch');
    host.sideAsk.models = [{ agentId: 'a', label: 'A', provider: '' }];
    await host.call('saveSettings', { mode: 'pinned', agentId: 'a', label: 'A' });
    assert.equal(host.events.length, 0, 'settings are not progress');
    host.sideAsk.startError = sideAskError('SIDE_ASK_UNSUPPORTED');
    await host.call('performAction', { sessionId: 's-g', action: 'analyze' }, 's-g');
    const failed = host.take('session').at(-1);
    assert.equal(failed.sessionId, 's-g');
    assert.match(failed.payload.session.analysisStatus.error, /暂不支持/);
  } finally { cleanup(); }
});
