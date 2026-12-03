'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { transcriptTurns, pageClaudeTurns, ClaudeTranscriptServer } = require('../src/harnesses/claude/claude-source.cjs');
const { ClaudeService } = require('../src/harnesses/claude/claude-service.cjs');
const { inspectorOwner, findInspector, parseLoopbackPorts, ClaudeInjector } = require('../src/harnesses/claude/claude-injector.cjs');
const { installClaudeMcp, disableClaudeMcp } = require('../src/claude-mcp-config.cjs');
const { runClaudeAnalysis } = require('../src/harnesses/claude/claude-runner.cjs');

const transcript = [
  { uuid: 'u1', type: 'user', timestamp: '2026-11-06T01:00:00Z', message: { content: '实现侧栏圆环' } },
  { uuid: 'thinking', type: 'assistant', message: { content: [{ type: 'thinking', thinking: 'private reasoning' }] } },
  { uuid: 'tool', type: 'assistant', message: { stop_reason: 'tool_use', content: [{ type: 'text', text: '检查中' }, { type: 'tool_use', name: 'Read' }] } },
  { uuid: 'result', type: 'user', message: { content: [{ type: 'tool_result', content: 'large result' }] } },
  { uuid: 'a1', type: 'assistant', timestamp: '2026-11-06T01:00:01Z', message: { stop_reason: 'end_turn', content: [{ type: 'text', text: '圆环实现完成' }] } },
  { uuid: 'side', type: 'user', isSidechain: true, message: { content: '子任务' } },
  { uuid: 'u2', type: 'user', message: { content: [{ type: 'image', source: {} }, { type: 'text', text: '继续验收' }] } },
];

test('Claude cleaning retains stable user/final-answer identities and timestamps', () => {
  const turns = transcriptTurns({ messages: transcript });
  assert.equal(turns.length, 2);
  assert.deepEqual(turns[0].items.map(item => item.id), ['u1', 'a1']);
  assert.equal(turns[0].completedAt, '2026-11-06T01:00:01Z');
  assert.equal(turns[1].items[0].content[0].text, '继续验收');
  assert.throws(() => transcriptTurns({ unsupported: [] }), /格式/);
  assert.throws(() => transcriptTurns([{ type: 'user', message: { content: '任务' } }]), /稳定身份/);
});

test('Claude source uses the same host snapshot across pages', async () => {
  const snapshots = [];
  const source = new ClaudeTranscriptServer(async (method, id, options) => {
    assert.equal(method, 'turns'); assert.equal(id, 'local_1'); snapshots.push(options.snapshotId);
    return pageClaudeTurns(transcriptTurns(transcript), options);
  });
  const first = await source.request('thread/turns/list', { threadId: 'local_1', limit: 1 });
  const second = await source.request('thread/turns/list', { threadId: 'local_1', limit: 1, cursor: first.nextCursor });
  assert.equal(first.data[0].id, 'u1'); assert.equal(second.data[0].id, 'u2'); assert.equal(snapshots[0], snapshots[1]);
  await assert.rejects(source.request('thread/turns/list', { threadId: 'local_1', cursor: 'missing' }), /分页/);
});

test('Claude cleans large tool results before transport and bounds transcript pages by bytes', () => {
  const raw = [...transcript, { uuid: 'big-tool', type: 'user', message: { content: [{ type: 'tool_result', content: 'x'.repeat(2000000) }] } }];
  assert.ok(Buffer.byteLength(JSON.stringify(raw)) > 1000000);
  assert.ok(Buffer.byteLength(JSON.stringify(pageClaudeTurns(transcriptTurns(raw)))) < 10000);
  const messages = Array.from({ length: 20 }, (_, i) => ({ uuid: `u${i}`, type: 'user', message: { content: '文'.repeat(30000) } }));
  const turns = transcriptTurns(messages);
  let cursor = null, count = 0;
  do {
    const page = pageClaudeTurns(turns, { cursor });
    assert.ok(Buffer.byteLength(JSON.stringify(page)) < 500000);
    count += page.data.length; cursor = page.nextCursor;
  } while (cursor);
  assert.equal(count, 20);
});

test('Claude service keeps Desktop identity, revisions and clear semantics through HTTP/MCP', async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-service-test-'));
  const service = new ClaudeService({ port: 0, stateFile: path.join(directory, 'state.json'), host: async (method, id) => {
    if (method === 'identity') return id === 'cli-1' ? { id: 'local_desktop-1' } : null;
    return { cwd: null };
  } });
  await service.start();
  t.after(async () => { await service.stop(); fs.rmSync(directory, { recursive: true, force: true }); });
  const key = JSON.stringify(['local', 'local_desktop-1']);
  const result = await service.rpc({ type: 'update', requestId: '1', key, expectedRevision: 0, record: { state: 'unfinished', progress: 50, note: '剩余验收' } });
  assert.equal(result.error, null);
  const progress = await service.tools('get_session_progress', { conversation_id: 'cli-1' });
  assert.equal(progress.key, key); assert.equal(progress.progress, 50);
  await assert.rejects(service.tools('get_session_progress', { conversation_id: 'unmapped-cli' }), /无法匹配/);
  const conflict = await service.rpc({ type: 'update', requestId: '2', key, expectedRevision: 0, record: null });
  assert.match(conflict.error, /其他窗口/);
  const pushed = await service.rpc({ type: 'update', requestId: '3', key, expectedRevision: progress.revision, record: { state: 'pushed', progress: 100, note: '' } });
  assert.match(pushed.error, /Git 远端/);
  const cleared = await service.tools('clear_session_progress', { conversation_id: key, expected_revision: progress.revision });
  assert.equal(cleared.cleared, true);
  assert.equal((await service.tools('get_session_progress', { conversation_id: key })).cleared, true);
  const url = `http://127.0.0.1:${service.http.credentials.port}`;
  assert.equal((await fetch(`${url}/snapshot`)).status, 401);
});

test('Claude host jobs correlate replies and reject outstanding work on service stop', async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-host-jobs-'));
  const service = new ClaudeService({ port: 0, stateFile: path.join(directory, 'state.json') });
  await service.start();
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const url = `http://127.0.0.1:${service.http.credentials.port}`;
  const headers = { Authorization: `Bearer ${service.http.credentials.token}`, 'Content-Type': 'application/json' };
  const reply = service.requestHost('session', 'local_1');
  const jobs = await (await fetch(`${url}/host-jobs`, { headers })).json();
  assert.equal(jobs.length, 1); assert.equal(jobs[0].threadId, 'local_1');
  await fetch(`${url}/host-reply`, { method: 'POST', headers, body: JSON.stringify({ id: jobs[0].id, result: { cwd: '/tmp/project' } }) });
  assert.deepEqual(await reply, { cwd: '/tmp/project' });
  const pending = service.requestHost('transcript', 'local_2');
  const rejected = assert.rejects(pending, /已停止/);
  await service.stop(); await rejected;
});

test('Claude MCP registration preserves unrelated settings and refuses an occupied name', t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-mcp-test-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const file = path.join(directory, '.claude.json');
  fs.writeFileSync(file, JSON.stringify({ theme: 'dark', mcpServers: { other: { command: 'other' } } }));
  installClaudeMcp({ file, scriptPath: '/test/bin/claude-session-status.cjs' });
  assert.equal(JSON.parse(fs.readFileSync(file)).theme, 'dark');
  disableClaudeMcp({ file });
  assert.deepEqual(JSON.parse(fs.readFileSync(file)).mcpServers, { other: { command: 'other' } });
  fs.writeFileSync(file, JSON.stringify({ mcpServers: { session_status: { command: 'foreign' } } }));
  assert.throws(() => installClaudeMcp({ file, scriptPath: '/test/bin/claude-session-status.cjs' }), /已存在其他/);
  assert.equal(disableClaudeMcp({ file }).removed, false);
  assert.equal(JSON.parse(fs.readFileSync(file)).mcpServers.session_status.command, 'foreign');
});

test('Inspector ownership rejects a foreign listener before contacting its endpoint', async () => {
  let signatureChecked = false;
  await assert.rejects(inspectorOwner({ execute: async (command) => {
    if (command.endsWith('lsof')) return { stdout: '123\n' };
    if (command.endsWith('/ps')) return { stdout: `${process.getuid()} /Applications/Other.app/Contents/MacOS/Other\n` };
    signatureChecked = true; return { stdout: '' };
  } }), /其他进程/);
  assert.equal(signatureChecked, false);
});

test('findInspector supports Claude port 6665, skips foreign listeners on default ports, and discovers dynamic loopback ports', async () => {
  assert.deepEqual(
    parseLoopbackPorts('p26544\nn127.0.0.1:6665\nn[::1]:7788\nn*:8080\nn0.0.0.0:9999\n'),
    [6665, 7788],
  );

  // Case 1: Claude listens on new port 6665
  const queried1 = [];
  const hit6665 = await findInspector({
    execute: async (command, args) => {
      if (command.endsWith('lsof') && args.includes('-iTCP:6665')) return { stdout: '26544\n' };
      if (command.endsWith('lsof')) { const err = new Error('none'); err.code = 1; throw err; }
      if (command.endsWith('/ps')) return { stdout: `${process.getuid()} /Applications/Claude.app/Contents/MacOS/Claude\n` };
      if (command.endsWith('/codesign')) return { stdout: '' };
      throw new Error(`Unexpected command ${command}`);
    },
    list: async port => {
      queried1.push(port);
      return [{ type: 'node', webSocketDebuggerUrl: `ws://127.0.0.1:${port}/abc` }];
    },
  });
  assert.equal(hit6665.pid, 26544);
  assert.equal(hit6665.port, 6665);
  assert.deepEqual(queried1, [6665]);

  // Case 2: Foreign process occupies 6665, Claude listens on legacy 9229 (must never contact 6665)
  const queried2 = [];
  const hit9229 = await findInspector({
    execute: async (command, args) => {
      if (command.endsWith('lsof') && args.includes('-iTCP:6665')) return { stdout: '111\n' };
      if (command.endsWith('lsof') && args.includes('-iTCP:9229')) return { stdout: '222\n' };
      if (command.endsWith('/ps') && args.includes('111')) return { stdout: `${process.getuid()} /Applications/Other.app/Contents/MacOS/Other\n` };
      if (command.endsWith('/ps') && args.includes('222')) return { stdout: `${process.getuid()} /Applications/Claude.app/Contents/MacOS/Claude\n` };
      if (command.endsWith('/codesign')) return { stdout: '' };
      const err = new Error('none'); err.code = 1; throw err;
    },
    list: async port => {
      queried2.push(port);
      return [{ type: 'node', webSocketDebuggerUrl: `ws://127.0.0.1:${port}/legacy` }];
    },
  });
  assert.equal(hit9229.pid, 222);
  assert.equal(hit9229.port, 9229);
  assert.deepEqual(queried2, [9229]);

  // Case 3: Future Claude version moves inspector to dynamic loopback port 7788
  const queried3 = [];
  const hitDynamic = await findInspector({
    execute: async (command, args) => {
      if (command.endsWith('lsof') && args.includes('-Fpn')) return { stdout: 'p333\nf196\nn127.0.0.1:7788\n' };
      if (command.endsWith('lsof') && args.includes('-iTCP:7788')) return { stdout: '333\n' };
      if (command.endsWith('lsof')) { const err = new Error('none'); err.code = 1; throw err; }
      if (command.endsWith('/ps')) return { stdout: `${process.getuid()} /Applications/Claude.app/Contents/MacOS/Claude\n` };
      if (command.endsWith('/codesign')) return { stdout: '' };
      throw new Error(`Unexpected command ${command}`);
    },
    list: async port => {
      queried3.push(port);
      return [{ type: 'node', webSocketDebuggerUrl: `ws://127.0.0.1:${port}/future` }];
    },
  });
  assert.equal(hitDynamic.pid, 333);
  assert.equal(hitDynamic.port, 7788);
  assert.deepEqual(queried3, [7788]);
});

test('attached Claude uses its heartbeat without repeatedly spawning native processes', async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-heartbeat-test-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  fs.writeFileSync(path.join(directory, 'attachment-host.json'), JSON.stringify({ pid: 123, checkedAt: Date.now(), views: [{ mounted: 4 }], error: null }));
  const injector = new ClaudeInjector({ stateFile: path.join(directory, 'state.json'), run: async () => { throw new Error('Unexpected subprocess'); } });
  injector.attachedPid = 123;
  assert.deepEqual(await injector.scan(), { state: 'attached', pid: 123, mounted: 4 });
});

test('a replacement daemon adopts the live Claude host without reopening the debugger', async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-adopt-test-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  fs.writeFileSync(path.join(directory, 'attachment-host.json'), JSON.stringify({ pid: 123, checkedAt: Date.now(), views: [{ mounted: 9 }] }));
  const calls = [];
  const injector = new ClaudeInjector({ stateFile: path.join(directory, 'state.json'), run: async command => {
    calls.push(command);
    if (command.endsWith('/ps')) return { stdout: `${process.getuid()} /Applications/Claude.app/Contents/MacOS/Claude\n` };
    if (command.endsWith('/codesign')) return { stdout: '' };
    throw new Error('Unexpected debugger or menu access');
  } });
  assert.deepEqual(await injector.scan(), { state: 'attached', pid: 123, mounted: 9 });
  await injector.scan(); assert.equal(calls.length, 2);
});

test('Claude analysis subprocess sends input on stdin with tool isolation and parses structured output', async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-runner-test-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const binary = path.join(directory, 'fake-claude');
  fs.writeFileSync(binary, `#!${process.execPath}\nlet input='';process.stdin.on('data',c=>input+=c);process.stdin.on('end',()=>console.log(JSON.stringify({structured_output:{args:process.argv.slice(2),input:JSON.parse(input),nested:process.env.CLAUDECODE}})));`, { mode: 0o700 });
  const result = await runClaudeAnalysis({ binary, input: { events: ['任务'] }, prompt: '分析', schema: { type: 'object' } });
  assert.deepEqual(result.input.events, ['任务']);
  assert.equal(result.args[result.args.indexOf('--tools') + 1], '');
  assert.ok(result.args.includes('--strict-mcp-config'));
  assert.ok(result.args.includes('--no-session-persistence'));
  assert.equal(result.nested, '');
});

test('Claude analysis timeout terminates its own subprocess', async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-timeout-test-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const binary = path.join(directory, 'fake-claude');
  fs.writeFileSync(binary, `#!${process.execPath}\nprocess.on('SIGTERM',()=>{});setInterval(()=>{},1000);`, { mode: 0o700 });
  await assert.rejects(runClaudeAnalysis({ binary, input: {}, prompt: '', schema: {}, timeoutMs: 150 }), /超时/);
});

test('closing a Claude panel does not cancel analysis and later manual marks remain current', async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-analysis-test-'));
  let release, started;
  const began = new Promise(resolve => { started = resolve; });
  const service = new ClaudeService({ port: 0, stateFile: path.join(directory, 'state.json'),
    host: async (method, id, options) => method === 'turns' ? pageClaudeTurns(transcriptTurns(transcript), options) : { cwd: null },
    run: async ({ input }) => {
      started(); await new Promise(resolve => { release = resolve; });
      return { summary: '已实现，剩余验收', tasks: [{ knownTaskId: null, title: '实现侧栏圆环', summary: '实现侧栏圆环', status: 'done', evidenceRefs: [input.events[0].ref] }], removedTaskIds: [] };
    } });
  await service.start();
  t.after(async () => { release?.(); await service.stop(); fs.rmSync(directory, { recursive: true, force: true }); });
  const key = JSON.stringify(['local', 'local_desktop-1']);
  const reply = await service.rpc({ type: 'analyze', key, requestId: 'analysis' });
  assert.equal(reply.error, null); await began;
  await service.rpc({ type: 'panel-event', action: 'close', key, requestId: 'closed' });
  const manual = await service.rpc({ type: 'update', key, requestId: 'manual', expectedRevision: 0, record: { state: 'unfinished', progress: 50, note: '用户手动记录' } });
  assert.equal(manual.error, null);
  const active = [...service.analysis.active.values()][0];
  release(); await active.promise;
  assert.equal(service.store.snapshot().records[key].progress, 50);
  assert.equal(service.store.snapshot().records[key].source, 'manual');
  assert.equal(service.store.analysisState(key).analysis.ledger.tasks.length, 1);
});

test('Claude transcript sanitization drops isMeta, strips multi-part reminders, cleans compact summaries, and avoids phantom turns', () => {
  const mixed = [
    {
      uuid: 'compact-1',
      type: 'user',
      isCompactSummary: true,
      message: {
        content: 'This session is being continued from a previous conversation that ran out of context.\n\n<system-reminder>\n<tools-used-before-summary>Read, Bash</tools-used-before-summary>\n</system-reminder>\nSummary:\n1. Primary Request: 实现干净任务标题。\n\nIf you need specific details from before compaction, read the full transcript at: /tmp/secret.jsonl\nContinue the conversation from where it left off without asking the user.',
      },
    },
    { uuid: 'meta-1', type: 'user', isMeta: true, message: { content: '<system-reminder>hidden meta reminder</system-reminder>' } },
    { uuid: 'cmd-1', type: 'user', message: { content: '<command-name>/reload-plugins</command-name>' } },
    { uuid: 'notif-1', type: 'user', message: { content: '<task-notification><task-id>t1</task-id></task-notification>' } },
    {
      uuid: 'real-u1',
      type: 'user',
      message: {
        content: [
          { type: 'text', text: '<system-reminder>\nThe session "子任务" finished.\n</system-reminder>' },
          { type: 'text', text: '按新方案修复标题和清洗逻辑' },
        ],
      },
    },
    { uuid: 'real-a1', type: 'assistant', message: { stop_reason: 'end_turn', content: [{ type: 'text', text: '已完成修复' }] } },
  ];
  const turns = transcriptTurns(mixed);
  assert.equal(turns.length, 2);
  const summaryText = turns[0].items[0].content[0].text;
  assert.match(summaryText, /^\[前情摘要\]\nSummary:/);
  assert.doesNotMatch(summaryText, /tools-used-before-summary|secret\.jsonl|Continue the conversation/);
  assert.equal(turns[1].items[0].content[0].text, '按新方案修复标题和清洗逻辑');
  assert.equal(turns[1].items[1].text, '已完成修复');
});

test('Claude dehydration collapses mid-session compact summaries, interim subagent blurbs, and long Markdown tables while preserving prefix hashes', () => {
  const { extractHistory } = require('../src/analysis-history.cjs');
  const tableLines = [
    '| 文件 | 改动 | 状态 |',
    '| :--- | :--- | :--- |',
    ...Array.from({ length: 10 }, (_, idx) => `| file-${idx}.js | update line ${idx} | done |`),
  ].join('\n');

  const prefixMessages = [
    {
      uuid: 'c1',
      type: 'user',
      isCompactSummary: true,
      message: { content: `This session is being continued from a previous conversation.\nSummary:\n${'1. Initial goal details.\n'.repeat(10)}` },
    },
    { uuid: 'a-c1', type: 'assistant', message: { stop_reason: 'end_turn', content: [{ type: 'text', text: '已恢复初始目标上下文' }] } },
    { uuid: 'u1', type: 'user', message: { content: '开始第 1 步并派发子代理' } },
    {
      uuid: 'a-interim-substantive',
      type: 'assistant',
      message: {
        stop_reason: 'end_turn',
        content: [{ type: 'text', text: `宿主侧已合入 14 行改动并交付。\n${'中间详细排查日志与对照内容。\n'.repeat(120)}末尾结论：沙箱测试全部通过。` }],
      },
    },
    {
      uuid: 'a-interim-noise',
      type: 'assistant',
      message: { stop_reason: 'end_turn', content: [{ type: 'text', text: "The sub-agent's result is interim: the regression suite is still running in its worktree." }] },
    },
    {
      uuid: 'a-final',
      type: 'assistant',
      message: { stop_reason: 'end_turn', content: [{ type: 'text', text: `第 1 步已验收。\n${tableLines}\n全部完成。` }] },
    },
    {
      uuid: 'c2-mid',
      type: 'user',
      isCompactSummary: true,
      message: { content: `This session is being continued from a previous conversation.\nSummary:\n${'Repeated old summary. '.repeat(200)}` },
    },
    { uuid: 'a-after-c2', type: 'assistant', message: { stop_reason: 'end_turn', content: [{ type: 'text', text: '继续执行第 2 步并已推送' }] } },
  ];

  const turnsN = transcriptTurns(prefixMessages);
  assert.equal(turnsN.length, 3);
  assert.match(turnsN[0].items[0].content[0].text, /^\[前情摘要\]\nSummary:/);
  assert.equal(turnsN[2].items[0].content[0].text, '[上下文已压缩，前文已包含于历史]');
  assert.equal(turnsN[2].items[1].text, '继续执行第 2 步并已推送');

  // Round 2: substantive interim answer kept & compressed <= 950 chars, pure interim noise dropped, final answer kept with collapsed table
  const r2Answers = turnsN[1].items.filter(item => item.type === 'agentMessage');
  assert.equal(r2Answers.length, 2);
  assert.ok(r2Answers[0].text.length <= 950);
  assert.match(r2Answers[0].text, /宿主侧已合入/);
  assert.match(r2Answers[0].text, /沙箱测试全部通过/);
  assert.doesNotMatch(r2Answers.map(a => a.text).join('\n'), /result is interim/);
  assert.match(r2Answers[1].text, /表格共 10 行数据已折叠/);

  // Prefix invariance: appending turn N+1 must not alter any of the first N turnHashes
  const withNext = [
    ...prefixMessages,
    { uuid: 'u-next', type: 'user', message: { content: '开始第 3 步' } },
    { uuid: 'a-next', type: 'assistant', message: { stop_reason: 'end_turn', content: [{ type: 'text', text: '第 3 步进行中' }] } },
  ];
  const extN = extractHistory({ hostId: 'local', threadId: 't', turns: turnsN });
  const extNext = extractHistory({ hostId: 'local', threadId: 't', turns: transcriptTurns(withNext) });
  assert.deepEqual(extNext.turnHashes.slice(0, extN.turnHashes.length), extN.turnHashes);
});

test('claude-harness extractRowTitle deduplicates doubled sidebar label text', () => {
  const vm = require('node:vm');
  const harnessCode = fs.readFileSync(path.join(__dirname, '../src/harnesses/claude/claude-harness.js'), 'utf8');
  const fakeWindow = { addEventListener: () => {}, removeEventListener: () => {}, location: { pathname: '/' } };
  const fakeDoc = { documentElement: { dataset: {}, style: { setProperty: () => {} } } };
  const ctx = { window: fakeWindow, document: fakeDoc, globalThis: fakeWindow, getComputedStyle: () => ({ paddingInlineStart: '0px', position: 'static' }), setInterval: () => 0, clearInterval: () => {} };
  vm.createContext(ctx);
  vm.runInContext(harnessCode, ctx);
  const { extractRowTitle } = fakeWindow.__sessionStatusHarness;

  const doubledRow = { querySelector: () => ({ textContent: '桌面代理交接桌面代理交接', innerText: '桌面代理交接' }) };
  assert.equal(extractRowTitle(doubledRow, { textContent: 'fallback' }, '会话'), '桌面代理交接');

  const doubledWithoutInnerText = { querySelector: () => ({ textContent: '桌面代理交接桌面代理交接' }) };
  assert.equal(extractRowTitle(doubledWithoutInnerText, { textContent: 'fallback' }, '会话'), '桌面代理交接');

  const multilineDoubled = { querySelector: () => ({ textContent: '桌面代理交接\n桌面代理交接' }) };
  assert.equal(extractRowTitle(multilineDoubled, { textContent: 'fallback' }, '会话'), '桌面代理交接');

  const puaSpace = { querySelector: () => ({ innerText: '桌面代理交接 \uF003', textContent: '桌面代理交接 \uF003' }) };
  assert.equal(extractRowTitle(puaSpace, { textContent: 'fallback' }, '会话'), '桌面代理交接');

  const puaNewline = { querySelector: () => ({ innerText: '桌面代理交接\n\uF003' }) };
  assert.equal(extractRowTitle(puaNewline, { textContent: 'fallback' }, '会话'), '桌面代理交接');

  const puaDoubled = { querySelector: () => ({ textContent: '桌面代理交接桌面代理交接\uF003' }) };
  assert.equal(extractRowTitle(puaDoubled, { textContent: 'fallback' }, '会话'), '桌面代理交接');

  const supplementaryAndZeroWidth = { querySelector: () => ({ innerText: '桌面\u200B代理交接 \u{F0123}' }) };
  assert.equal(extractRowTitle(supplementaryAndZeroWidth, { textContent: 'fallback' }, '会话'), '桌面代理交接');
});

test('claude-harness reconcile prefers snapshot.sessionTitles over noisy DOM title', () => {
  const vm = require('node:vm');
  const harnessCode = fs.readFileSync(path.join(__dirname, '../src/harnesses/claude/claude-harness.js'), 'utf8');
  const button = { style: { paddingInlineStart: '0px' }, getAttribute: () => null, closest: () => row };
  const row = {
    tagName: 'DIV',
    isConnected: true,
    style: { position: 'static' },
    getAttribute: () => null,
    closest: selector => (selector === '[data-row-key]' ? { getAttribute: () => 'code:local_abc' } : selector === '[data-row]' ? row : null),
    querySelectorAll: selector => (selector === '[data-row-main-button]' ? [button] : []),
    querySelector: () => ({ innerText: '脏DOM标题 \uF003', textContent: '脏DOM标题 \uF003', getAttribute: () => null }),
    append: () => {},
    addEventListener: () => {},
  };
  const fakeWindow = { addEventListener: () => {}, removeEventListener: () => {}, location: { pathname: '/' } };
  const fakeDoc = {
    documentElement: { dataset: {}, style: { setProperty: () => {} } },
    querySelectorAll: selector => (selector === '.dframe-sidebar .df-session-list [data-row]' ? [row] : []),
    createElement: () => ({ className: '', style: { cssText: '' } }),
  };
  const ctx = {
    window: fakeWindow,
    document: fakeDoc,
    globalThis: fakeWindow,
    getComputedStyle: node => (node === button ? { paddingInlineStart: '0px' } : { position: 'static' }),
    setInterval: () => 0,
    clearInterval: () => {},
  };
  vm.createContext(ctx);
  vm.runInContext(harnessCode, ctx);

  const mounted = new Map();
  const dummyBtn = { addEventListener: () => {} };
  fakeWindow.__sessionStatusHarness.reconcile({
    mounted,
    unmount: () => {},
    attachHost: () => ({ host: { isConnected: true }, button: dummyBtn, original: {} }),
    paint: () => {},
    paintVisibility: () => {},
    openPanel: () => {},
    closePanel: () => {},
    isPanelEntry: () => false,
    getSnapshot: () => ({ sessionTitles: { local_abc: '桌面代理交接' } }),
  });
  assert.equal(mounted.get(row).title, '桌面代理交接');
});

test('claude-harness reconcile uses declarative CSS layout that survives main-button swaps and indent changes', () => {
  const vm = require('node:vm');
  const harnessCode = fs.readFileSync(path.join(__dirname, '../src/harnesses/claude/claude-harness.js'), 'utf8');
  const styleNodes = new Map();
  const makeStyleBag = () => {
    const props = new Map();
    return {
      paddingInlineStart: '',
      position: '',
      setProperty: (k, v) => props.set(k, v),
      getPropertyValue: k => props.get(k) || '',
      removeProperty: k => props.delete(k),
      _props: props,
    };
  };
  const makeEl = (tag) => {
    const attrs = new Map();
    const el = {
      tagName: tag.toUpperCase(),
      isConnected: true,
      parentNode: null,
      children: [],
      style: makeStyleBag(),
      setAttribute: (k, v) => attrs.set(k, String(v)),
      getAttribute: k => (attrs.has(k) ? attrs.get(k) : null),
      removeAttribute: k => attrs.delete(k),
      append: child => { child.parentNode = el; el.children.push(child); },
      remove: () => { if (el.id) styleNodes.delete(el.id); el.isConnected = false; },
      addEventListener: () => {},
    };
    return el;
  };
  let activeMain = makeEl('button');
  activeMain.closest = () => row;
  const row = makeEl('div');
  row.closest = selector => (selector === '[data-row-key]' ? { getAttribute: () => 'code:local_unread' } : selector === '[data-row]' ? row : null);
  row.querySelectorAll = selector => (selector === '[data-row-main-button]' && activeMain ? [activeMain] : []);
  row.querySelector = () => ({ innerText: '审计台账更新', textContent: '审计台账更新', getAttribute: () => null });

  const head = makeEl('head');
  head.append = node => { if (node.id) styleNodes.set(node.id, node); head.children.push(node); };
  const fakeWindow = { addEventListener: () => {}, removeEventListener: () => {}, location: { pathname: '/' } };
  const fakeDoc = {
    head,
    documentElement: { dataset: {}, style: makeStyleBag() },
    getElementById: id => styleNodes.get(id) || null,
    querySelectorAll: selector => (selector === '.dframe-sidebar .df-session-list [data-row]' ? [row] : []),
    createElement: tag => makeEl(tag),
  };
  let hasDfVars = true;
  const ctx = {
    window: fakeWindow,
    document: fakeDoc,
    globalThis: fakeWindow,
    getComputedStyle: node => ({
      paddingInlineStart: node === activeMain ? '22px' : '0px',
      position: 'static',
      getPropertyValue: name => (hasDfVars && name === '--df-row-px' ? '2px' : ''),
    }),
    setInterval: () => 0,
    clearInterval: () => {},
  };
  vm.createContext(ctx);
  vm.runInContext(harnessCode, ctx);

  const mounted = new Map();
  const unmounted = [];
  const harness = fakeWindow.__sessionStatusHarness;
  const runReconcile = () => harness.reconcile({
    mounted,
    unmount: entry => { harness.unmount(entry); mounted.delete(entry.row); unmounted.push(entry); },
    attachHost: () => ({ host: { isConnected: true }, button: { addEventListener: () => {} }, original: {} }),
    paint: () => {},
    paintVisibility: () => {},
    openPanel: () => {},
    closePanel: () => {},
    isPanelEntry: () => false,
    getSnapshot: () => ({ sessionTitles: { local_unread: '审计台账更新' } }),
  });

  runReconcile();
  const injectedStyle = styleNodes.get('agent-things-claude-layout');
  assert.ok(injectedStyle, 'expected declarative layout style element');
  assert.match(injectedStyle.textContent, /var\(--df-row-px, 2px\) \+ var\(--df-row-indent, 0px\)\)\) \+ 28px\) !important/);
  assert.match(injectedStyle.textContent, /height: 28px; display: flex; align-items: center; justify-content: center;/);
  assert.doesNotMatch(injectedStyle.textContent, /\* 0\.3/);
  assert.equal(row.getAttribute('data-agent-things-mounted'), '1');
  assert.equal(activeMain.style.paddingInlineStart, '', 'must not hardcode static inline padding on main button');
  assert.equal(row.style.getPropertyValue('--agent-things-row-inset'), '', 'live CSS vars need no static fallback inset');

  // Simulate React swapping <button data-row-main-button> -> <a data-row-main-button> (e.g. unread / route transition)
  const replacedMain = makeEl('a');
  replacedMain.closest = () => row;
  activeMain = replacedMain;
  runReconcile();
  assert.equal(mounted.get(row).main, replacedMain);
  assert.equal(row.getAttribute('data-agent-things-mounted'), '1');
  assert.equal(replacedMain.style.paddingInlineStart, '');

  // Simulate entering inline rename mode where [data-row-main-button] temporarily disappears
  activeMain = null;
  runReconcile();
  assert.equal(mounted.size, 0);
  assert.equal(unmounted.length, 1);
  assert.equal(row.getAttribute('data-agent-things-mounted'), null);

  // Fallback when --df-row-px is absent measures native padding once into --agent-things-row-inset
  hasDfVars = false;
  activeMain = replacedMain;
  runReconcile();
  assert.equal(row.getAttribute('data-agent-things-mounted'), '1');
  assert.equal(row.style.getPropertyValue('--agent-things-row-inset'), '22px');

  // Dispose removes injected layout stylesheet cleanly
  harness.dispose();
  assert.equal(styleNodes.has('agent-things-claude-layout'), false);
});

test('ClaudeService syncSnapshot includes clean local sessionTitles mapping', () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-titles-test-'));
  try {
    const service = new ClaudeService({
      port: 0,
      stateFile: path.join(directory, 'state.json'),
      localSource: {
        loadSessions: () => [
          { sessionId: 'local_1', title: ' 桌面代理交接 ' },
          { sessionId: 'local_empty', title: '   ' },
          { sessionId: null, title: 'ignored' },
        ],
        resolve: () => null,
      },
    });
    const snapshot = service.syncSnapshot();
    assert.deepEqual(snapshot.sessionTitles, { local_1: '桌面代理交接' });
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});
