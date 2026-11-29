'use strict';
// OKtaMind adapter for the shared progress tools.
// OKtaMind tells the MCP server which session a call belongs to through `_meta["com.oktamind/sessionId"]`,
// so the model-facing tools do not carry `conversation_id` and cannot point at another session.
// Depends only on the shared core files and Node built-ins so the plugin package stays self-contained.
const path = require('node:path');
const { ManualStatusStore } = require('../../manual-status-store.cjs');
const { getTools, callProgressTool } = require('../../progress-tools.cjs');
const { progressError } = require('../../progress-error.cjs');
const { normalizeProjectPath } = require('../../project-path.cjs');
const { inspectGit } = require('../../analysis-git.cjs');

const SESSION_META_KEY = 'com.oktamind/sessionId';
const WORKSPACE_META_KEY = 'com.oktamind/workspacePath';
const LEDGER_FILE = 'progress-ledger.json';
const LANG = 'zh';
// A ledger key segment is limited to 512 characters; leave room for the `local` prefix.
const MAX_SESSION_ID_LENGTH = 400;

const READ_ONLY = new Set(['get_session_progress', 'list_all_session_statuses']);
const ANNOTATIONS = {
  get_session_progress: { readOnlyHint: true },
  list_all_session_statuses: { readOnlyHint: true },
  update_session_progress: { readOnlyHint: false, destructiveHint: false },
  update_session_tasks: { readOnlyHint: false, destructiveHint: false },
  clear_session_progress: { destructiveHint: true },
};

// The host supplies the session identifier and the Git scope. Task-source navigation is unavailable here.
function buildToolCatalog() {
  return getTools(LANG).map(tool => {
    const schema = structuredClone(tool.inputSchema);
    const properties = schema.properties || {};
    delete properties.conversation_id;
    if (Array.isArray(schema.required)) {
      schema.required = schema.required.filter(name => name !== 'conversation_id');
      if (!schema.required.length) delete schema.required;
    }
    // A model that still sends conversation_id is ignored rather than rejected by schema validation.
    delete schema.additionalProperties;
    if (properties.project_path) properties.project_path = { type: 'string', description: '可选。当前工作区的绝对路径，仅用于按工程归类；不是绝对路径时被忽略' };
    if (properties.current_session_id) properties.current_session_id = { type: 'string', description: '可选。默认就是当前会话，通常无需填写' };
    if (properties.tasks?.items?.properties?.source) delete properties.tasks.items.properties.source;
    const description = tool.description.replace(/指定会话/g, '当前会话');
    return { name: tool.name, description, inputSchema: schema, annotations: { ...ANNOTATIONS[tool.name] } };
  });
}

function safeProjectPath(value) {
  if (typeof value !== 'string' || !path.isAbsolute(value)) return undefined;
  try { return normalizeProjectPath(value) || undefined; } catch { return undefined; }
}

function sessionIdFrom(meta, store) {
  const value = meta?.[SESSION_META_KEY];
  if (typeof value !== 'string' || !value.trim()) {
    throw progressError('INVALID_ARGUMENT', `缺少会话标识：宿主没有在请求的 _meta 中提供 ${SESSION_META_KEY}，无法确定要读写哪个会话的进度`);
  }
  const id = value.trim();
  // An id that is itself a full ledger key would be taken verbatim by the core and cross the session boundary.
  if (id.length > MAX_SESSION_ID_LENGTH || store.validKey(id)) throw progressError('INVALID_ARGUMENT', '会话标识无效');
  return id;
}

const coreOptions = {
  resolveProjects: async () => ({}),
  resolveSources: async () => { throw progressError('CAPABILITY_UNAVAILABLE', '当前宿主不支持定位任务来源，请省略 source'); },
  onChange: () => {},
  lang: LANG,
};

async function inspectWorkspaceGit(workspacePath) {
  const projectPath = safeProjectPath(workspacePath) || null;
  const git = projectPath ? await inspectGit(projectPath) : { status: workspacePath === null ? 'checked' : 'unknown', hasRepository: false, hasRemote: false };
  return { ...git, projectPath, projectKnown: Boolean(projectPath) || workspacePath === null };
}

/** dataDir may be a function so nothing touches the data directory until the first real call. */
function createProgressCaller({ dataDir }) {
  let store = null;
  const open = () => {
    if (store) return store;
    const dir = typeof dataDir === 'function' ? dataDir() : dataDir;
    if (typeof dir !== 'string' || !path.isAbsolute(dir)) throw progressError('HOST_UNAVAILABLE', '宿主没有提供数据目录（环境变量 PLUGIN_DATA），无法读写进度');
    return (store = new ManualStatusStore(path.join(dir, LEDGER_FILE), { lang: LANG }));
  };
  return async function callTool(name, args, meta) {
    if (!Object.hasOwn(ANNOTATIONS, name)) throw new Error('未知工具');
    if (!args || typeof args !== 'object' || Array.isArray(args)) throw new Error('工具参数无效');
    const real = open();
    const input = { ...args };
    delete input.conversation_id;
    const projectPath = safeProjectPath(input.project_path);
    if (projectPath) input.project_path = projectPath; else delete input.project_path;
    if (name === 'list_all_session_statuses') {
      if (!input.current_session_id && typeof meta?.[SESSION_META_KEY] === 'string') input.current_session_id = meta[SESSION_META_KEY].trim();
    } else {
      input.conversation_id = sessionIdFrom(meta, real);
    }
    const workspacePath = meta?.[WORKSPACE_META_KEY];
    if (workspacePath !== undefined) {
      const boundPath = safeProjectPath(workspacePath);
      if (boundPath) input.project_path = boundPath; else delete input.project_path;
    }
    if (name === 'update_session_tasks' && Array.isArray(input.tasks)) {
      input.tasks = input.tasks.map(task => {
        if (!task || typeof task !== 'object' || Array.isArray(task)) return task;
        const { source, ...rest } = task; // eslint-disable-line no-unused-vars
        return rest;
      });
    }
    // Read-only tools get a view that cannot write (see readOnlyView).
    return callProgressTool(READ_ONLY.has(name) ? readOnlyView(real) : real, name, input, {
      ...coreOptions, projectGit: () => inspectWorkspaceGit(workspacePath),
    });
  };
}

// Read-only view: the only write on the read path is enrichProjects, which always takes the write lock. Make it a no-op and
// make every other write entry point throw, so a read tool can never leave anything in the data directory.
function readOnlyView(store) {
  const noWrite = new Set(['write', 'transaction', 'update', 'applyTaskDelta', 'beginAnalysis', 'updateAnalysis', 'finishAnalysis', 'recoverPending', 'enrichTaskSources']);
  return new Proxy(store, {
    get(target, property) {
      if (property === 'enrichProjects') return () => false;
      if (noWrite.has(property)) return () => { throw new Error(`只读工具不允许调用 store.${String(property)}`); };
      const value = Reflect.get(target, property, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
}

module.exports = { SESSION_META_KEY, WORKSPACE_META_KEY, LEDGER_FILE, LANG, ANNOTATIONS, buildToolCatalog, createProgressCaller, inspectWorkspaceGit, readOnlyView };
