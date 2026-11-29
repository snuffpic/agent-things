'use strict';
// The OKtaMind plugin's MCP server, started the way OKtaMind starts it (PLUGIN_DATA in the environment, session id in _meta).
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const test = require('node:test');
const { buildPlugin, startMcp, tempDir } = require('./oktamind-support.cjs');

const plugin = buildPlugin();
test.after(() => plugin.cleanup());

const task = (title, status) => ({ knownTaskId: null, title, summary: title, status });

test('the model-facing tools take the session from the host and advertise the pushed state', async () => {
  const data = tempDir('at-mcp-data-');
  const mcp = startMcp(plugin.pluginDir, data);
  try {
    const init = await mcp.initialize();
    assert.equal(init.result.serverInfo.name, 'session-progress');
    const tools = await mcp.tools();
    assert.deepEqual(tools.map(tool => tool.name).sort(), ['clear_session_progress', 'get_session_progress', 'list_all_session_statuses', 'update_session_progress', 'update_session_tasks']);
    for (const tool of tools) {
      assert.ok(!('conversation_id' in (tool.inputSchema.properties || {})), `${tool.name} must not take conversation_id`);
      assert.ok(!(tool.inputSchema.required || []).includes('conversation_id'));
      assert.equal(typeof tool.annotations, 'object', `${tool.name} has annotations`);
    }
    const progress = tools.find(tool => tool.name === 'update_session_progress');
    assert.ok(progress.inputSchema.properties.state.enum.includes('pushed'));
    const tasks = tools.find(tool => tool.name === 'update_session_tasks');
    assert.ok(!('source' in tasks.inputSchema.properties.tasks.items.properties));
    assert.equal(tools.find(tool => tool.name === 'get_session_progress').annotations.readOnlyHint, true);
    assert.equal(tools.find(tool => tool.name === 'clear_session_progress').annotations.destructiveHint, true);
  } finally { mcp.stop(); fs.rmSync(data, { recursive: true, force: true }); }
});

test('writes land in the ledger under PLUGIN_DATA, per session id from _meta; a model-supplied conversation_id is ignored', async () => {
  const data = tempDir('at-mcp-data-');
  const mcp = startMcp(plugin.pluginDir, data);
  try {
    await mcp.initialize();
    const created = await mcp.call('update_session_tasks', { expected_revision: 0, summary: '实现与验收', tasks: [task('实现导出', 'done'), task('用户验收', 'todo')], removedTaskIds: [], conversation_id: 'someone-else' }, 'sess-A');
    assert.equal(created.isError, false, created.text);
    assert.equal(created.data.totalTasks, 2);
    assert.equal(created.data.completedTasks, 1);
    const ledger = JSON.parse(fs.readFileSync(path.join(data, 'progress-ledger.json'), 'utf8'));
    assert.deepEqual(Object.keys(ledger.records), [JSON.stringify(['local', 'local:sess-A'])], 'only the session from _meta was written');
    const other = await mcp.call('get_session_progress', {}, 'sess-B');
    assert.equal(other.isError, false);
    assert.match(other.text, /暂无记录/, 'another session sees nothing');
    const mine = await mcp.call('get_session_progress', {}, 'sess-A');
    assert.equal(mine.data.progress, 50);
    assert.equal(mine.data.tasks.length, 2);
    const manual = await mcp.call('update_session_progress', { expected_revision: mine.data.revision, state: 'completed', progress: 100, note: '收尾' }, 'sess-A');
    assert.equal(manual.data.state, 'completed');
    const cleared = await mcp.call('clear_session_progress', { expected_revision: manual.data.revision }, 'sess-A');
    assert.equal(cleared.data.cleared, true);
  } finally { mcp.stop(); fs.rmSync(data, { recursive: true, force: true }); }
});

test('missing or invalid session ids, pushed without trusted Git scope, and stale revisions are refused', async () => {
  const data = tempDir('at-mcp-data-');
  const mcp = startMcp(plugin.pluginDir, data);
  try {
    await mcp.initialize();
    const noSession = await mcp.call('get_session_progress', {});
    assert.equal(noSession.isError, true);
    assert.match(noSession.text, /缺少会话标识/);
    const keyAsId = await mcp.call('get_session_progress', {}, JSON.stringify(['local', 'x']));
    assert.equal(keyAsId.isError, true, 'an id shaped like a ledger key must not cross the session boundary');
    const pushed = await mcp.call('update_session_progress', { expected_revision: 0, state: 'pushed', progress: 100 }, 's');
    assert.equal(pushed.isError, true);
    assert.match(pushed.text, /无法检测 Git/);
    assert.equal((await mcp.call('update_session_tasks', { expected_revision: 0, summary: 's', tasks: [task('甲', 'todo')], removedTaskIds: [] }, 's')).isError, false);
    const stale = await mcp.call('update_session_tasks', { expected_revision: 0, summary: 's', tasks: [task('乙', 'todo')], removedTaskIds: [] }, 's');
    assert.equal(stale.isError, true);
    assert.equal(stale.response.result.structuredContent.errorInfo.code, 'REVISION_CONFLICT');
  } finally { mcp.stop(); fs.rmSync(data, { recursive: true, force: true }); }
});

test('pushed requires a Git remote in the workspace authenticated by the MCP host', async () => {
  const data = tempDir('at-mcp-git-');
  const mcp = startMcp(plugin.pluginDir, data);
  try {
    await mcp.initialize();
    const workspace = path.join(data, 'workspace');
    execFileSync('git', ['init', '-q', workspace]);
    const call = (id, boundWorkspace) => mcp.request('tools/call', {
      name: 'update_session_progress',
      arguments: { project_path: workspace, expected_revision: 0, state: 'pushed', progress: 100 },
      _meta: { 'com.oktamind/sessionId': id, 'com.oktamind/workspacePath': boundWorkspace },
    });
    assert.equal((await call('no-remote', workspace)).result.isError, true);
    execFileSync('git', ['-C', workspace, 'remote', 'add', 'origin', 'https://example.invalid/project.git']);
    assert.equal((await call('unbound', null)).result.isError, true, 'model project_path cannot authorize pushed');
    const pushed = await call('bound', workspace);
    assert.notEqual(pushed.result.isError, true, pushed.result.content[0].text);
    assert.equal((await mcp.call('get_session_progress', {}, 'bound')).data.state, 'pushed');
  } finally { mcp.stop(); fs.rmSync(data, { recursive: true, force: true }); }
});

test('read-only tools leave nothing in the data directory', async () => {
  const data = tempDir('at-mcp-data-');
  const mcp = startMcp(plugin.pluginDir, data);
  try {
    await mcp.initialize();
    await mcp.call('get_session_progress', {}, 'only-reading');
    await mcp.call('list_all_session_statuses', { scope: 'recent_25' }, 'only-reading');
    assert.deepEqual(fs.readdirSync(data), [], 'no ledger, no lock file');
  } finally { mcp.stop(); fs.rmSync(data, { recursive: true, force: true }); }
});

test('two server processes writing the same ledger do not lose updates (portable write lock)', async () => {
  const data = tempDir('at-mcp-data-');
  const a = startMcp(plugin.pluginDir, data);
  const b = startMcp(plugin.pluginDir, data);
  try {
    await Promise.all([a.initialize(), b.initialize()]);
    const results = await Promise.all(Array.from({ length: 6 }, (_, i) => (i % 2 ? a : b).call('update_session_tasks',
      { expected_revision: 0, summary: `会话 ${i}`, tasks: [task(`事项 ${i}`, 'todo')], removedTaskIds: [] }, `session-${i}`)));
    assert.deepEqual(results.map(result => result.isError), [false, false, false, false, false, false], results.map(result => result.text).join('\n'));
    const ledger = JSON.parse(fs.readFileSync(path.join(data, 'progress-ledger.json'), 'utf8'));
    assert.equal(Object.keys(ledger.records).length, 6, 'all six sessions are in the ledger');
    assert.ok(!fs.existsSync(path.join(data, 'progress-ledger.json.write-lock')), 'the lock is released');
  } finally { a.stop(); b.stop(); fs.rmSync(data, { recursive: true, force: true }); }
});
