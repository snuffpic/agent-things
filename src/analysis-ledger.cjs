'use strict';
const crypto = require('node:crypto');
const { readConfiguredLang, getUi } = require('./i18n.cjs');

const STATES = new Set(['todo', 'in_progress', 'blocked', 'needs_verification', 'done']);
// 短总结按显示宽度计：汉字、全角符号与表情占 2，英文、数字与半角标点占 1。
// 中文上限 40（约 20 个汉字或 40 个英文字符），英文上限 60。超出时截断并补省略号，不拒收。
const isWide = ch => /[\u1100-\u115F\u2E80-\uA4CF\uAC00-\uD7A3\uF900-\uFAFF\uFE30-\uFE4F\uFF00-\uFF60\uFFE0-\uFFE6]|\p{Extended_Pictographic}/u.test(ch);
const displayWidth = text => [...text].reduce((sum, ch) => sum + (isWide(ch) ? 2 : 1), 0);
function fitTaskSummary(text, limit) {
  const trimmed = text.trim().replace(/\s+/g, ' ');
  if (displayWidth(trimmed) <= limit) return trimmed;
  let out = '', width = 0;
  for (const ch of trimmed) {
    const w = isWide(ch) ? 2 : 1;
    if (width + w > limit - 1) break;
    out += ch; width += w;
  }
  return out.trimEnd() + '…';
}

const exactKeys = (value, keys) => value && typeof value === 'object' && !Array.isArray(value) &&
  Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));

function summarizeTasks(ledger, { lang = readConfiguredLang() } = {}) {
  const totalTasks = ledger.tasks.length;
  const completedTasks = ledger.tasks.filter(task => task.status === 'done').length;
  const remainingTasks = totalTasks - completedTasks;
  const known = totalTasks > 0;
  const percent = known ? Math.round(completedTasks * 100 / totalTasks) : null;
  const ui = getUi(lang);
  return {
    totalTasks,
    completedTasks,
    remainingTasks,
    percent,
    remainingPercent: percent === null ? null : 100 - percent,
    basis: totalTasks
      ? ui.t('basisPattern', { done: completedTasks, total: totalTasks, remaining: remainingTasks, remainingPercent: 100 - percent })
      : ui.strings.basisEmpty,
  };
}

function mergeAnalysis(previous, output, allowedRefs, { lang = readConfiguredLang(), maxTaskSummaryLength } = {}) {
  const en = lang === 'en';
  const maxSummaryWidth = Number.isInteger(maxTaskSummaryLength) ? maxTaskSummaryLength : (en ? 60 : 40);
  const keys = ['summary', 'tasks', 'removedTaskIds', ...(Object.hasOwn(output || {}, 'gitPush') ? ['gitPush'] : [])];
  if (!exactKeys(output, keys) || typeof output.summary !== 'string' || !Array.isArray(output.tasks) || !Array.isArray(output.removedTaskIds)) {
    throw new Error(en ? 'Invalid analysis result format' : '分析结果格式无效');
  }
  const known = new Map((previous?.tasks || []).map(task => [task.id, task]));
  const removed = new Set();
  for (const id of output.removedTaskIds) {
    if (typeof id !== 'string' || !known.has(id) || removed.has(id)) {
      throw new Error(en ? 'Invalid removedTaskIds entry' : '移除任务标识无效');
    }
    removed.add(id);
  }
  const seen = new Set(), changes = [];
  const refs = new Set(allowedRefs);
  let gitPush = previous?.gitPush;
  if (Object.hasOwn(output, 'gitPush')) {
    const value = output.gitPush;
    if (!exactKeys(value, ['status', 'evidenceRefs']) || !['unknown', 'not_pushed', 'pushed'].includes(value.status) ||
        !Array.isArray(value.evidenceRefs) || value.evidenceRefs.some(ref => typeof ref !== 'string' || !refs.has(ref)) ||
        (value.status === 'pushed' && !value.evidenceRefs.length)) {
      throw new Error(en ? 'Invalid gitPush status or evidence' : '推送状态或证据无效');
    }
    gitPush = { status: value.status, evidenceRefs: [...new Set(value.evidenceRefs)] };
  }
  for (const [index, task] of output.tasks.entries()) {
    if (!exactKeys(task, ['knownTaskId', 'title', 'status', 'evidenceRefs', ...(Object.hasOwn(task, 'summary') ? ['summary'] : [])]) ||
        (task.knownTaskId !== null && typeof task.knownTaskId !== 'string') ||
        typeof task.title !== 'string' || !task.title.trim() || !STATES.has(task.status) || !Array.isArray(task.evidenceRefs) ||
        task.evidenceRefs.some(ref => typeof ref !== 'string' || !refs.has(ref))) {
      throw new Error(en ? 'Invalid task entry or evidenceRefs' : '任务结果或证据无效');
    }
    if (Object.hasOwn(task, 'summary') && typeof task.summary !== 'string') {
      throw new Error(en
        ? `Invalid short summary for task #${index + 1} "${task.title}": summary must be a string.`
        : `第 ${index + 1} 项任务“${task.title}”的短总结无效：summary 必须是文字`);
    }
    if (task.knownTaskId !== null && (!known.has(task.knownTaskId) || seen.has(task.knownTaskId) || removed.has(task.knownTaskId))) {
      throw new Error(en ? 'Conflicting task identifier' : '任务标识冲突');
    }
    const id = task.knownTaskId ?? crypto.randomUUID();
    seen.add(id);
    // 空白短总结视同未提供，沿用原来的；超长的截断到上限。
    const given = typeof task.summary === 'string' && task.summary.trim() ? fitTaskSummary(task.summary, maxSummaryWidth) : undefined;
    const summary = given ?? (known.get(id)?.title === task.title ? known.get(id).summary : undefined);
    changes.push({ id, title: task.title, ...(summary ? { summary } : {}), status: task.status, evidenceRefs: [...new Set(task.evidenceRefs)] });
  }
  const result = new Map([...known].filter(([id]) => !removed.has(id)));
  for (const task of changes) result.set(task.id, task);
  const ledger = { summary: output.summary, tasks: [...result.values()], ...(gitPush ? { gitPush } : {}) };
  return { ...ledger, ...summarizeTasks(ledger, { lang }) };
}

module.exports = { fitTaskSummary, displayWidth, mergeAnalysis, summarizeTasks };
