'use strict';
// 单一真相源：所有 harness（codex / claude / dsh / antigravity / oktamind）共用的目录解析。
// 任何模块都不要硬编码 Application Support 下的具体宿主目录。
//
// 优先级：宿主专属 env > AGENT_THINGS_DATA_DIR > 平台默认。
const os = require('node:os');
const path = require('node:path');

const HOSTS = ['codex', 'claude', 'dsh', 'antigravity', 'oktamind'];
// 根 CLI（agent-things）历史上就是 Codex 侧入口，默认保持它。
const DEFAULT_HOST = 'codex';

// `{ env: undefined }` 表示"这个调用方没有环境"，别再回落到宿主进程的真实 env，
// 否则测试与嵌套运行时会被外层 shell 的 AGENT_THINGS_* 污染。
function envOf(opts) {
  return Object.prototype.hasOwnProperty.call(opts, 'env') ? opts.env : process.env;
}

const trimmed = value => (typeof value === 'string' && value.trim() ? value.trim() : '');

function homeOf(env) {
  const source = arguments.length === 0 ? process.env : env;
  return trimmed(source?.HOME) || trimmed(source?.USERPROFILE) || os.homedir();
}

function appSupportRoot(opts = {}) {
  const env = envOf(opts);
  const platform = opts.platform || process.platform;
  const home = opts.home || homeOf(env);
  const explicit = trimmed(env?.AGENT_THINGS_APP_SUPPORT);
  if (explicit) return path.resolve(explicit);
  if (platform === 'darwin') return path.join(home, 'Library', 'Application Support');
  if (platform === 'win32') return path.resolve(trimmed(env?.APPDATA) || path.join(home, 'AppData', 'Roaming'));
  const xdg = trimmed(env?.XDG_DATA_HOME);
  return xdg ? path.resolve(xdg) : path.join(home, '.local', 'share');
}

// AgentThings 根：claude / dsh / oktamind 三个 harness 共用，插件自身的数据都落在这里。
function agentThingsRoot(opts = {}) {
  const env = envOf(opts);
  const explicit = trimmed(env?.AGENT_THINGS_DATA_DIR);
  if (explicit) return path.resolve(explicit);
  return path.join(appSupportRoot({ ...opts, env }), 'AgentThings');
}

function dataDirFor(host = DEFAULT_HOST, opts = {}) {
  if (!HOSTS.includes(host)) throw new TypeError(`未知 harness: ${host}`);
  const env = envOf(opts);
  const home = opts.home || homeOf(env);
  const platform = opts.platform || process.platform;

  if (host === 'antigravity') {
    return path.resolve(trimmed(env?.AGENT_THINGS_ANTIGRAVITY_DIR)
      || path.join(home, '.gemini', 'antigravity', 'session-status'));
  }
  if (host === 'codex') {
    // 历史位置，向后兼容既有安装。
    return path.resolve(trimmed(env?.AGENT_THINGS_CODEX_DIR)
      || path.join(appSupportRoot({ env, platform, home }), 'CodexSessionStatus'));
  }

  const hostEnv = {
    claude: env?.AGENT_THINGS_CLAUDE_DIR,
    dsh: env?.AGENT_THINGS_DSH_DIR,
    oktamind: env?.AGENT_THINGS_OKTAMIND_DIR,
  }[host];
  if (trimmed(hostEnv)) return path.resolve(trimmed(hostEnv));
  // dsh 沿用 AgentThings/deepseek 的历史命名，避免老状态文件失联。
  const folder = host === 'dsh' ? 'deepseek' : host;
  return path.join(agentThingsRoot({ env, platform, home }), folder);
}

function logDirFor(host = DEFAULT_HOST, opts = {}) {
  const env = envOf(opts);
  const home = opts.home || homeOf(env);
  const platform = opts.platform || process.platform;
  const explicit = trimmed(env?.AGENT_THINGS_LOG_DIR);
  if (explicit) return path.resolve(explicit);
  if (platform === 'darwin') {
    const base = path.join(home, 'Library', 'Logs');
    return host === 'codex' ? path.join(base, 'CodexSessionStatus') : path.join(base, 'AgentThings', host);
  }
  return path.join(dataDirFor(host, { env, platform, home }), 'logs');
}

function detectHost(env) {
  // 显式传入 undefined 表示"没有环境"，默认参数会把它换回宿主 process.env，必须避开。
  const source = arguments.length === 0 ? process.env : env;
  const host = trimmed(source?.AGENT_THINGS_HOST);
  return HOSTS.includes(host) ? host : DEFAULT_HOST;
}

// 仅用于读取旧版安装留下的文件，写入路径一律走 dataDirFor。
function legacyCodexDataDir(opts = {}) {
  const env = envOf(opts);
  const platform = opts.platform || process.platform;
  const home = opts.home || homeOf(env);
  return path.join(appSupportRoot({ env, platform, home }), 'CodexSessionStatus');
}

module.exports = {
  HOSTS,
  DEFAULT_HOST,
  homeOf,
  appSupportRoot,
  agentThingsRoot,
  dataDirFor,
  logDirFor,
  detectHost,
  legacyCodexDataDir,
};
