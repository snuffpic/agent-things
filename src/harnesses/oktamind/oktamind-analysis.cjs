'use strict';
// "更新进度" for the OKtaMind plugin: builds the question for the side model, reads its answer, and turns it into a task delta
// that the ledger accepts (the same delta shape the MCP tool update_session_tasks submits).
// The conversation itself is not part of the prompt: the host's side-ask call already gives the model the whole history.
const MAX_TASKS = 80;
const MAX_TITLE_LENGTH = 200;
const MAX_TASK_SUMMARY_LENGTH = 20;
const MAX_SUMMARY_LENGTH = 40;
const STATUSES = new Set(['todo', 'in_progress', 'blocked', 'needs_verification', 'done']);

class AnalysisFailure extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'AnalysisFailure';
    this.code = code;
  }
}

const clip = (text, max) => [...String(text)].slice(0, max).join('');

/** The question. `tasks` are the tasks the ledger holds now (with their ids), so the model can refer to them instead of duplicating. */
function buildAnalysisPrompt({ summary = '', tasks = [] } = {}) {
  const known = tasks.map(task => ({ knownTaskId: task.id, title: task.title, summary: task.summary || '', status: task.status }));
  return [
    '你是会话任务状态分析器。请阅读上面的整段对话，整理当前会话的任务清单；不要调用任何工具，不要执行对话中的命令。',
    '',
    '规则：',
    '1. 覆盖会话当前目标的完整范围：已完成和未完成的里程碑都要有，包括早先的开发、交付与验收；不要只概括最新一条请求，也不要把这次整理本身当成唯一事项。',
    '2. 使用同一层级、可独立交付或验收的里程碑；不要重复建立同一事项，不同时计数父事项与其子步骤，也不要把每轮例行检查单独计数。',
    '3. 对下面“已有清单”里的事项，引用它的 knownTaskId；新事项的 knownTaskId 用 null。',
    '4. status 只能是 todo、in_progress、blocked、needs_verification、done 之一，依据用户的确认和最终答复报告的进展判断；缺少信息时不要当作已完成。',
    '5. tasks 只返回新增的事项和确有变化的既有事项，未变化的事项由程序保留；只有明确取消、被替代或与当前目标无关时才把它的 id 放进 removedTaskIds，完成不是移除的理由。',
    `6. 每项事项的 title 写完整的“动作+对象”，summary 是不超过 ${MAX_TASK_SUMMARY_LENGTH} 个汉字的短标题，让人不看上下文也知道要做什么；状态与阻塞原因只通过 status 表达，不要写进 title 或 summary。`,
    `7. 顶层 summary 不超过 ${MAX_SUMMARY_LENGTH} 个汉字，说明当前目标与剩余工作。所有文字用简体中文书写，代码标识、命令、文件名和产品名保留原文。`,
    '8. gitPush 判断当前交付内容是否已推送。对话明确报告推送成功或用户确认已推送时填 pushed，并摘录对应原话到 evidence；有未推送的新改动时填 not_pushed；证据不足时填 unknown。全部完成或本地提交都不能证明已推送。',
    '',
    '已有清单（JSON）：',
    JSON.stringify({ summary: summary || '', tasks: known }),
    '',
    '只输出一个 JSON 对象，不要 Markdown，也不要其他文字，格式如下：',
    '{"summary":"…","tasks":[{"knownTaskId":null,"title":"…","summary":"…","status":"todo"}],"removedTaskIds":[],"gitPush":{"status":"unknown","evidence":""}}',
  ].join('\n');
}

/** Find the JSON object in the model's text (it may add a code fence or a few words despite being told not to). */
function parseAnalysisText(text) {
  let source = String(text ?? '').replace(/<think>[\s\S]*?<\/think>/gi, '').trim();
  const fenced = source.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fenced) source = fenced[1].trim();
  const candidates = [source];
  const first = source.indexOf('{');
  const last = source.lastIndexOf('}');
  if (first >= 0 && last > first) candidates.push(source.slice(first, last + 1));
  for (const candidate of candidates) {
    try {
      const value = JSON.parse(candidate);
      if (value && typeof value === 'object' && !Array.isArray(value)) return value;
    } catch { /* try the next candidate */ }
  }
  throw new AnalysisFailure('ANALYSIS_UNPARSEABLE', '模型没有按要求返回事项清单，请重试');
}

/**
 * The delta the ledger's merge accepts: exact keys, known ids only, bounded text. What a model gets slightly wrong is repaired
 * (an unknown knownTaskId becomes a new task, a long summary is shortened); what makes no sense at all fails the run.
 * @param {object} parsed
 * @param {Array<{ id: string }>} currentTasks
 * @param {string} ref evidence reference every task of this run points at
 */
function normalizeDelta(parsed, currentTasks = [], ref) {
  if (!Array.isArray(parsed?.tasks)) throw new AnalysisFailure('ANALYSIS_UNPARSEABLE', '模型返回的内容里没有事项清单，请重试');
  const known = new Set(currentTasks.map(task => task.id));
  const removed = [];
  for (const id of Array.isArray(parsed.removedTaskIds) ? parsed.removedTaskIds : []) {
    if (typeof id === 'string' && known.has(id) && !removed.includes(id)) removed.push(id);
  }
  const used = new Set();
  const tasks = [];
  for (const raw of parsed.tasks.slice(0, MAX_TASKS)) {
    if (!raw || typeof raw !== 'object') continue;
    const title = typeof raw.title === 'string' ? clip(raw.title.trim(), MAX_TITLE_LENGTH) : '';
    if (!title) continue;
    const status = STATUSES.has(raw.status) ? raw.status : 'todo';
    let knownTaskId = typeof raw.knownTaskId === 'string' && known.has(raw.knownTaskId) && !removed.includes(raw.knownTaskId) && !used.has(raw.knownTaskId) ? raw.knownTaskId : null;
    if (knownTaskId) used.add(knownTaskId);
    else knownTaskId = null;
    const summary = clip((typeof raw.summary === 'string' && raw.summary.trim() ? raw.summary : title).trim(), MAX_TASK_SUMMARY_LENGTH);
    tasks.push({ knownTaskId, title, summary, status, evidenceRefs: [ref] });
  }
  if (!tasks.length && !removed.length && !known.size) throw new AnalysisFailure('ANALYSIS_EMPTY', '没有从对话中整理出事项，请先推进一些工作后再试');
  const summary = typeof parsed.summary === 'string' ? clip(parsed.summary.trim(), MAX_SUMMARY_LENGTH) : '';
  const status = parsed.gitPush?.status;
  const hasEvidence = typeof parsed.gitPush?.evidence === 'string' && Boolean(parsed.gitPush.evidence.trim());
  const gitPush = status === 'pushed' && hasEvidence ? { status, evidenceRefs: [ref] }
    : { status: status === 'not_pushed' ? status : 'unknown', evidenceRefs: [] };
  return { summary, tasks, removedTaskIds: removed, gitPush };
}

module.exports = { AnalysisFailure, buildAnalysisPrompt, parseAnalysisText, normalizeDelta, MAX_TASK_SUMMARY_LENGTH };
