'use strict';
// The question asked of the side model and the reading of its answer for the OKtaMind plugin's "更新进度".
const assert = require('node:assert/strict');
const test = require('node:test');
const { AnalysisFailure, buildAnalysisPrompt, parseAnalysisText, normalizeDelta } = require('../src/harnesses/oktamind/oktamind-analysis.cjs');
const { mergeAnalysis } = require('../src/analysis-ledger.cjs');

const ledgerTasks = [
  { id: 't1', title: '实现登录页', summary: '实现登录页', status: 'done', evidenceRefs: ['m1'] },
  { id: 't2', title: '接入验证码', summary: '接入验证码', status: 'todo', evidenceRefs: ['m1'] },
];

test('the prompt lists the known tasks with their ids, asks for one JSON object, and carries no product-brand wording', () => {
  const prompt = buildAnalysisPrompt({ summary: '做登录页', tasks: ledgerTasks });
  assert.ok(prompt.includes('"knownTaskId":"t1"') && prompt.includes('"knownTaskId":"t2"'));
  assert.ok(prompt.includes('做登录页'));
  assert.match(prompt, /只输出一个 JSON 对象/);
  for (const status of ['todo', 'in_progress', 'blocked', 'needs_verification', 'done']) assert.ok(prompt.includes(status), status);
  assert.ok(!/claude/i.test(prompt));
  assert.ok(buildAnalysisPrompt().includes('"tasks":[]'), 'a session without a ledger gets an empty list');
});

test('the answer is found in plain JSON, in a code fence, after a few words, and after a thinking block; anything else fails', () => {
  const value = { summary: 's', tasks: [], removedTaskIds: [] };
  const json = JSON.stringify(value);
  assert.deepEqual(parseAnalysisText(json), value);
  assert.deepEqual(parseAnalysisText('```json\n' + json + '\n```'), value);
  assert.deepEqual(parseAnalysisText('好的，结果如下：\n' + json + '\n希望有帮助'), value);
  assert.deepEqual(parseAnalysisText('<think>想一想 {不是答案}</think>' + json), value);
  for (const bad of ['', '抱歉，我无法完成', '[1,2,3]', '{ not json', undefined, null]) {
    assert.throws(() => parseAnalysisText(bad), error => error instanceof AnalysisFailure && error.code === 'ANALYSIS_UNPARSEABLE', String(bad));
  }
});

test('the delta has exactly the shape the ledger merge accepts, and merging it gives the right tasks', () => {
  const parsed = {
    summary: '  只剩验收  ',
    tasks: [
      { knownTaskId: 't2', title: '接入验证码', summary: '接入验证码', status: 'done' },
      { knownTaskId: null, title: '验收登录页', summary: '验收登录页', status: 'needs_verification' },
    ],
    removedTaskIds: ['t1'],
  };
  const delta = normalizeDelta(parsed, ledgerTasks, 'm7');
  assert.deepEqual(Object.keys(delta).sort(), ['gitPush', 'removedTaskIds', 'summary', 'tasks']);
  assert.equal(delta.gitPush.status, 'unknown');
  assert.equal(delta.summary, '只剩验收');
  assert.deepEqual(delta.tasks.map(task => Object.keys(task).sort()), delta.tasks.map(() => ['evidenceRefs', 'knownTaskId', 'status', 'summary', 'title']));
  assert.ok(delta.tasks.every(task => task.evidenceRefs.length === 1 && task.evidenceRefs[0] === 'm7'));
  const merged = mergeAnalysis({ summary: 'x', tasks: ledgerTasks }, delta, ['m1', 'm7'], { lang: 'zh' });
  assert.deepEqual(merged.tasks.map(task => [task.title, task.status]).sort(), [['接入验证码', 'done'], ['验收登录页', 'needs_verification']]);
  assert.equal(merged.percent, 50);
});

test('what a model gets slightly wrong is repaired, what is nonsense fails', () => {
  const tasks = [
    { knownTaskId: 'ghost', title: '陌生编号', summary: '这条短标题明显超过了二十个汉字的限制所以要被截短', status: 'done' }, // unknown id, long summary
    { knownTaskId: 't2', title: '甲', status: 'half-done' }, // no summary, invalid status
    { knownTaskId: 't2', title: '重复引用', summary: '重复', status: 'todo' }, // same id twice
    { knownTaskId: null, title: '   ', summary: 'x', status: 'todo' }, // empty title
    'not an object',
  ];
  const delta = normalizeDelta({ summary: 'y'.repeat(100), tasks, removedTaskIds: ['t1', 't1', 'ghost', 5] }, ledgerTasks, 'm1');
  assert.deepEqual(delta.removedTaskIds, ['t1'], 'only known ids, once');
  assert.equal(delta.tasks.length, 3);
  assert.equal(delta.tasks[0].knownTaskId, null, 'an unknown id becomes a new task');
  assert.ok([...delta.tasks[0].summary].length <= 20);
  assert.deepEqual([delta.tasks[1].knownTaskId, delta.tasks[1].status, delta.tasks[1].summary], ['t2', 'todo', '甲']);
  assert.equal(delta.tasks[2].knownTaskId, null, 'the same known task cannot be changed twice in one answer');
  assert.ok([...delta.summary].length <= 40);
  mergeAnalysis({ summary: 'x', tasks: ledgerTasks }, delta, ['m1'], { lang: 'zh' }); // does not throw

  assert.throws(() => normalizeDelta({ summary: 'x' }, ledgerTasks, 'm1'), error => error.code === 'ANALYSIS_UNPARSEABLE');
  assert.throws(() => normalizeDelta({ summary: 'x', tasks: [] }, [], 'm1'), error => error.code === 'ANALYSIS_EMPTY', 'nothing to record for a session with no ledger is a failure');
  assert.deepEqual(normalizeDelta({ summary: 'x', tasks: [] }, ledgerTasks, 'm1').tasks, [], 'but "no change" is fine for a session that has one');
});
