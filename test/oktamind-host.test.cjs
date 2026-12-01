'use strict';
// The host half of the OKtaMind plugin, loaded from the built plugin directory with a fake host ctx.
// The model's writes come from the real MCP server process, so change detection is exercised across processes.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const test = require('node:test');
const { buildPlugin, startMcp, tempDir, fakeHostContext, waitFor } = require('./oktamind-support.cjs');

const plugin = buildPlugin();
test.after(() => plugin.cleanup());

const task = (title, status) => ({ knownTaskId: null, title, summary: title, status });

function startHost() {
  const dataDir = tempDir('at-host-data-');
  const host = fakeHostContext({ dataDir });
  // Fresh module instance per test: the host entry keeps no module-level state, but require caches the file.
  const entry = path.join(plugin.pluginDir, 'src/harnesses/oktamind/oktamind-host.cjs');
  delete require.cache[entry];
  const mod = require(entry);
  mod.apply(host.ctx);
  return { host, dataDir, mod, cleanup() { host.dispose(); fs.rmSync(dataDir, { recursive: true, force: true }); } };
}

test('the host entry declares only the services it uses and registers its operations', () => {
  const { host, mod, cleanup } = startHost();
  try {
    assert.deepEqual(mod.inject, ['events', 'remote', 'commands', 'sideAsk', 'sessionQuery']);
    assert.equal(mod.name, 'session-progress');
    assert.deepEqual(host.ctx.remote.list(), ['getCard', 'getSession', 'getSettings', 'listModels', 'locate', 'performAction', 'rpc', 'saveSettings', 'watch']);
    assert.deepEqual([...host.commands.keys()], ['things']);
  } finally { cleanup(); }
});

test('getSession: an empty session reads as unstarted; the title from the page is kept; a bad id is a 500 envelope, not a throw', async () => {
  const { host, cleanup } = startHost();
  try {
    const blank = await host.call('getSession', { sessionId: 's1', title: '  修复登录  ' });
    assert.equal(blank.status, 200);
    assert.equal(blank.body.session.conversationId, 's1');
    assert.equal(blank.body.session.title, '修复登录');
    assert.equal(blank.body.session.state, 'unstarted');
    assert.equal(blank.body.session.progress, null);
    assert.equal(blank.body.session.lang, 'zh');
    assert.equal((await host.call('getSession', {}, null)).body.session, null, 'no session open: nothing to read');
    const fromCall = await host.call('getSession', {}, 's-from-call');
    assert.equal(fromCall.body.session.conversationId, 's-from-call', 'the session of the call is the default');
    const bad = await host.call('getSession', { sessionId: JSON.stringify(['local', 'x']) });
    assert.equal(bad.status, 500);
    assert.match(bad.body.error, /无效/);
  } finally { cleanup(); }
});

test('performAction: save, conflict (409), clear, locate, and the update-info stub', async () => {
  const { host, cleanup } = startHost();
  try {
    const saved = await host.call('performAction', { sessionId: 's1', action: 'update', payload: { expectedRevision: 0, record: { state: 'unfinished', progress: 40, note: '先做一半' }, title: '会话一' } });
    assert.equal(saved.status, 200);
    assert.equal(saved.body.session.progress, 40);
    assert.equal(saved.body.session.note, '先做一半');
    assert.equal(saved.body.session.title, '会话一');
    const revision = saved.body.session.recordRevision;
    assert.ok(revision > 0);

    const stale = await host.call('performAction', { sessionId: 's1', action: 'update', payload: { expectedRevision: 0, record: { state: 'completed', progress: 100, note: '' } } });
    assert.equal(stale.status, 409, 'a save based on an old revision is a conflict');
    assert.equal(stale.body.errorInfo.code, 'REVISION_CONFLICT');

    const pushed = await host.call('performAction', { sessionId: 's1', action: 'update', payload: { expectedRevision: revision, record: { state: 'pushed', progress: 100, note: '' } } });
    assert.equal(pushed.status, 400);
    assert.match(pushed.body.error, /无法检测 Git/);

    // (analyze is a real run now; test/oktamind-parity-host.test.cjs covers it)
    const savedFetch = globalThis.fetch;
    let fetchCount = 0;
    let latestVersion = '1.4.0';
    globalThis.fetch = async (url) => {
      fetchCount += 1;
      assert.equal(url, 'https://registry.npmjs.org/agent-things/latest');
      return { ok: true, status: 200, json: async () => ({ name: 'agent-things', version: latestVersion }) };
    };
    try {
      const info1 = await host.call('performAction', { action: 'app-update-info' });
      assert.equal(info1.body.updateInfo.unsupported, false);
      assert.equal(info1.body.updateInfo.canUpgrade, false);
      assert.equal(info1.body.updateInfo.available, false);
      assert.equal(fetchCount, 1);

      // Within the 1-hour cache window, non-forced calls reuse cached version check.
      const infoCached = await host.call('performAction', { action: 'app-update-info' });
      assert.equal(fetchCount, 1);
      assert.equal(infoCached.body.updateInfo.latestVersion, '1.4.0');

      // Forced check hits registry and reports available=true with manual hint, never auto-upgrading.
      latestVersion = '9.9.9';
      const infoForced = await host.call('performAction', { action: 'app-update-info', payload: { force: true } });
      assert.equal(fetchCount, 2);
      assert.equal(infoForced.body.updateInfo.available, true);
      assert.equal(infoForced.body.updateInfo.latestVersion, '9.9.9');
      assert.equal(infoForced.body.updateInfo.canUpgrade, false);
      assert.match(infoForced.body.updateInfo.manualHint, /npm/);

      const noAuto = await host.call('performAction', { action: 'app-update-start' });
      assert.equal(noAuto.body.updateInfo.canUpgrade, false);
      assert.equal(noAuto.body.updateInfo.update, null);
    } finally {
      globalThis.fetch = savedFetch;
    }
    assert.equal((await host.call('performAction', { sessionId: 's1', action: 'nope' })).status, 400);
    assert.equal((await host.call('performAction', { action: 'update' })).status, 400, 'an action needs a session');

    const located = await host.call('locate', { sessionId: 's1', source: { locator: '这是一段来源原文' } });
    assert.equal(located.status, 200);
    assert.equal(located.body.located, false);
    assert.match(located.body.message, /暂不支持/);

    const cleared = await host.call('performAction', { sessionId: 's1', action: 'clear', payload: { expectedRevision: revision } });
    assert.equal(cleared.status, 200);
    assert.equal(cleared.body.session.progress, null);
    assert.equal(cleared.body.session.state, 'unstarted');
  } finally { cleanup(); }
});

test('Git is checked in the selected session workspace and controls manual and automatic purple rings', async () => {
  const { host, dataDir, cleanup } = startHost();
  try {
    const workspace = path.join(dataDir, 'repo');
    execFileSync('git', ['init', '-q', workspace]);
    host.ctx.sessionQuery = { getWorkspacePath: id => id === 'git-session' ? workspace : null };
    const key = JSON.stringify(['local', 'local:git-session']);
    const git = () => host.call('rpc', { message: { type: 'project-git', key } });
    const save = () => host.call('performAction', { sessionId: 'git-session', action: 'update', payload: { record: { state: 'pushed', progress: 100, note: '' } } });
    assert.equal((await git()).body.projectGit.hasRemote, false);
    assert.match((await save()).body.error, /尚未配置 Git 远端/);
    execFileSync('git', ['-C', workspace, 'remote', 'add', 'origin', 'https://example.invalid/project.git']);
    assert.equal((await git()).body.projectGit.hasRemote, true);
    assert.equal((await host.call('getSession', { sessionId: 'other' })).body.session.projectGit.hasRemote, false);
    assert.equal((await save()).body.session.state, 'pushed');
    assert.equal((await host.call('watch')).body.items['git-session'].state, 'pushed');
    host.sideAsk.reply = { text: JSON.stringify({ summary: '已完成', tasks: [task('完成交付', 'done')], removedTaskIds: [], gitPush: { status: 'pushed', evidence: '已推送到 origin/main' } }) };
    await host.call('performAction', { sessionId: 'git-session', action: 'analyze' });
    await waitFor(() => host.take('summary').some(event => event.payload.items['git-session']?.totalTasks === 1));
    assert.equal((await host.call('watch')).body.items['git-session'].state, 'pushed');
    execFileSync('git', ['-C', workspace, 'remote', 'remove', 'origin']);
    assert.equal((await git()).body.projectGit.hasRemote, false);
    assert.match((await save()).body.error, /尚未配置 Git 远端/);
  } finally { cleanup(); }
});

test('watch returns every session with progress and starts pushing; a change made by the MCP server process is pushed within a moment', async () => {
  const { host, dataDir, cleanup } = startHost();
  const mcp = startMcp(plugin.pluginDir, dataDir);
  try {
    await mcp.initialize();
    assert.deepEqual((await host.call('watch')).body.items, {}, 'nothing yet');

    const created = await mcp.call('update_session_tasks', { expected_revision: 0, summary: '两件事', tasks: [task('甲', 'done'), task('乙', 'todo')], removedTaskIds: [] }, 'sess-M');
    assert.equal(created.isError, false, created.text);
    const summary = await waitFor(() => host.take('summary')[0]);
    assert.deepEqual(Object.keys(summary.payload.items), ['sess-M']);
    assert.equal(summary.payload.items['sess-M'].progress, 50);
    assert.equal(summary.payload.items['sess-M'].totalTasks, 2);
    assert.equal(summary.sessionId, null, 'row marks go to every page');

    const detail = await waitFor(() => host.take('session')[0]);
    assert.equal(detail.sessionId, 'sess-M', 'the sidebar card update goes only to pages with that session open');
    assert.equal(detail.payload.sessionId, 'sess-M');
    assert.equal(detail.payload.session.completedTasks, 1);
    assert.equal(detail.payload.session.tasks.length, 2);

    const watched = (await host.call('watch')).body;
    assert.equal(watched.items['sess-M'].completedTasks, 1);
    assert.ok(watched.revision > 0);

    const before = host.events.length;
    const cleared = await mcp.call('clear_session_progress', { expected_revision: created.data.revision }, 'sess-M');
    assert.equal(cleared.isError, false, cleared.text);
    const gone = await waitFor(() => host.take('summary')[1]);
    assert.deepEqual(gone.payload.items, { 'sess-M': null }, 'a cleared session loses its mark');
    assert.ok(host.events.length > before);
  } finally { mcp.stop(); cleanup(); }
});

test('a save made in the sidebar is announced to the other pages immediately, and not announced twice by the file watcher', async () => {
  const { host, cleanup } = startHost();
  try {
    await host.call('watch');
    await host.call('performAction', { sessionId: 's2', action: 'update', payload: { expectedRevision: 0, record: { state: 'unfinished', progress: 25, note: '' } } });
    assert.equal(host.take('summary').length, 1, 'announced right away');
    assert.equal(host.take('session')[0].sessionId, 's2');
    await new Promise(resolve => setTimeout(resolve, 400));
    assert.equal(host.take('summary').length, 1, 'the file watcher finds nothing new to announce');
  } finally { cleanup(); }
});

test('many changes at once are chunked and the per-session pushes are capped, so the push budget is never blown', async () => {
  const { host, dataDir, cleanup } = startHost();
  const mcp = startMcp(plugin.pluginDir, dataDir);
  try {
    await mcp.initialize();
    await host.call('watch');
    // Build a ledger with 150 sessions in one go, then touch the file so the host sees them all as changed at once.
    const records = {};
    for (let i = 0; i < 150; i += 1) records[JSON.stringify(['local', `local:bulk-${i}`])] = { state: 'unfinished', progress: 10, note: '', source: 'manual', actionSequence: i + 1, revision: i + 1, updatedAt: 1000 + i };
    const ledger = { version: 1, revision: 150, actionSequence: 150, records, analysis: {}, timeline: [] };
    const file = path.join(dataDir, 'progress-ledger.json');
    fs.writeFileSync(`${file}.tmp`, JSON.stringify(ledger));
    fs.renameSync(`${file}.tmp`, file);
    await waitFor(() => host.take('summary').length >= 2);
    const seen = new Set(host.take('summary').flatMap(event => Object.keys(event.payload.items)));
    assert.equal(seen.size, 150, 'every changed session is in some summary push');
    assert.ok(host.take('summary').every(event => Object.keys(event.payload.items).length <= 100), 'each summary push carries at most 100 sessions');
    assert.ok(host.take('session').length <= 20, 'at most 20 detailed pushes per change');
  } finally { mcp.stop(); cleanup(); }
});

test('after the plugin is stopped nothing is pushed and the ledger watcher is gone; a push the platform rejects is logged, not thrown', async () => {
  const { host, dataDir, cleanup } = startHost();
  const mcp = startMcp(plugin.pluginDir, dataDir);
  try {
    await mcp.initialize();
    await host.call('watch');
    host.state.emitError = Object.assign(new Error('rate limited'), { code: 'PLUGIN_EVENT_RATE_LIMITED' });
    await mcp.call('update_session_tasks', { expected_revision: 0, summary: 's', tasks: [task('甲', 'todo')], removedTaskIds: [] }, 'sess-R');
    await waitFor(() => host.warnings.some(line => /rate limited/.test(line)));
    assert.equal(host.events.length, 0);
    host.state.emitError = null;
    host.dispose();
    const next = await mcp.call('get_session_progress', {}, 'sess-R');
    await mcp.call('update_session_progress', { expected_revision: next.data.revision, state: 'completed', progress: 100, note: '' }, 'sess-R');
    await new Promise(resolve => setTimeout(resolve, 500));
    assert.equal(host.events.length, 0, 'a stopped plugin pushes nothing');
  } finally { mcp.stop(); cleanup(); }
});

test('a corrupt ledger is reported as an error envelope and recovers once the file is fixed', async () => {
  const dataDir = tempDir('at-host-corrupt-');
  const file = path.join(dataDir, 'progress-ledger.json');
  fs.writeFileSync(file, '{ not json');
  const host = fakeHostContext({ dataDir });
  const entry = path.join(plugin.pluginDir, 'src/harnesses/oktamind/oktamind-host.cjs');
  try {
    require(entry).apply(host.ctx);
    const broken = await host.call('getSession', { sessionId: 's' });
    assert.equal(broken.status, 500);
    assert.ok(broken.body.error);
    assert.ok(host.warnings.length >= 1, 'the failure is logged');
    fs.writeFileSync(file, JSON.stringify({ version: 1, revision: 0, records: {} }));
    const fixed = await host.call('getSession', { sessionId: 's' });
    assert.equal(fixed.status, 200, 'the same host recovers without a restart');
  } finally { host.dispose(); fs.rmSync(dataDir, { recursive: true, force: true }); }
});
