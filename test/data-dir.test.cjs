'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

const {
  HOSTS,
  dataDirFor,
  logDirFor,
  detectHost,
  agentThingsRoot,
  appSupportRoot,
  legacyCodexDataDir,
} = require('../src/data-dir.cjs');

const home = path.join(path.sep, 'Users', 'example');
const base = { home, platform: 'darwin' };

test('各 harness 默认目录互不重叠，且不再共用 Codex 容器', () => {
  const dirs = Object.fromEntries(HOSTS.map(host => [host, dataDirFor(host, { ...base, env: {} })]));
  assert.equal(new Set(Object.values(dirs)).size, HOSTS.length);
  assert.equal(dirs.codex, path.join(home, 'Library/Application Support/CodexSessionStatus'));
  assert.equal(dirs.dsh, path.join(home, 'Library/Application Support/AgentThings/deepseek'));
  assert.equal(dirs.claude, path.join(home, 'Library/Application Support/AgentThings/claude'));
  assert.equal(dirs.oktamind, path.join(home, 'Library/Application Support/AgentThings/oktamind'));
  assert.equal(dirs.antigravity, path.join(home, '.gemini/antigravity/session-status'));
  for (const host of HOSTS.filter(host => host !== 'codex')) {
    assert.ok(!dirs[host].includes('CodexSessionStatus'), `${host} 不应落在 Codex 容器里`);
  }
});

test('AGENT_THINGS_DATA_DIR 统一改写 AgentThings 三兄弟的根', () => {
  const env = { AGENT_THINGS_DATA_DIR: '/tmp/at-root' };
  assert.equal(agentThingsRoot({ env, ...base }), '/tmp/at-root');
  assert.equal(dataDirFor('dsh', { env, ...base }), '/tmp/at-root/deepseek');
  assert.equal(dataDirFor('claude', { env, ...base }), '/tmp/at-root/claude');
  assert.equal(dataDirFor('oktamind', { env, ...base }), '/tmp/at-root/oktamind');
  // codex / antigravity 有独立的历史位置，不受这个根影响
  assert.equal(dataDirFor('codex', { env, ...base }), path.join(home, 'Library/Application Support/CodexSessionStatus'));
  assert.equal(dataDirFor('antigravity', { env, ...base }), path.join(home, '.gemini/antigravity/session-status'));
});

test('宿主专属 env 覆盖优先于全局根', () => {
  const env = {
    AGENT_THINGS_DATA_DIR: '/tmp/at-root',
    AGENT_THINGS_DSH_DIR: '/tmp/dsh-only',
    AGENT_THINGS_CLAUDE_DIR: '/tmp/claude-only',
    AGENT_THINGS_CODEX_DIR: '/tmp/codex-only',
    AGENT_THINGS_ANTIGRAVITY_DIR: '/tmp/agy-only',
    AGENT_THINGS_OKTAMIND_DIR: '/tmp/om-only',
  };
  assert.equal(dataDirFor('dsh', { env, ...base }), '/tmp/dsh-only');
  assert.equal(dataDirFor('claude', { env, ...base }), '/tmp/claude-only');
  assert.equal(dataDirFor('codex', { env, ...base }), '/tmp/codex-only');
  assert.equal(dataDirFor('antigravity', { env, ...base }), '/tmp/agy-only');
  assert.equal(dataDirFor('oktamind', { env, ...base }), '/tmp/om-only');
});

test('AGENT_THINGS_HOST 决定默认宿主，非法值回落 codex', () => {
  assert.equal(detectHost({}), 'codex');
  assert.equal(detectHost({ AGENT_THINGS_HOST: 'dsh' }), 'dsh');
  assert.equal(detectHost({ AGENT_THINGS_HOST: 'oktamind' }), 'oktamind');
  assert.equal(detectHost({ AGENT_THINGS_HOST: 'nope' }), 'codex');
  assert.equal(detectHost({ AGENT_THINGS_HOST: '  ' }), 'codex');
});

test('显式传 undefined 的 env 不会回落到宿主进程的真实环境', () => {
  const previous = process.env.AGENT_THINGS_HOST;
  process.env.AGENT_THINGS_HOST = 'dsh';
  try {
    // 无参调用跟随进程环境；显式 undefined 则视为"没有环境"，回到默认宿主
    assert.equal(detectHost(), 'dsh');
    assert.equal(detectHost(undefined), 'codex');
    assert.equal(
      dataDirFor('codex', { home, platform: 'darwin', env: undefined }),
      path.join(home, 'Library/Application Support/CodexSessionStatus'),
    );
  } finally {
    if (previous === undefined) delete process.env.AGENT_THINGS_HOST;
    else process.env.AGENT_THINGS_HOST = previous;
  }
});

test('平台默认目录：darwin / linux / win32', () => {
  assert.equal(appSupportRoot({ env: {}, home, platform: 'darwin' }), path.join(home, 'Library/Application Support'));
  assert.equal(appSupportRoot({ env: {}, home, platform: 'linux' }), path.join(home, '.local/share'));
  assert.equal(
    appSupportRoot({ env: { XDG_DATA_HOME: '/xdg' }, home, platform: 'linux' }),
    '/xdg',
  );
  assert.equal(
    appSupportRoot({ env: { APPDATA: 'C:\\Users\\example\\AppData\\Roaming' }, home, platform: 'win32' }),
    path.resolve('C:\\Users\\example\\AppData\\Roaming'),
  );
});

test('日志目录分宿主，codex 保持旧位置', () => {
  assert.equal(logDirFor('codex', { ...base, env: {} }), path.join(home, 'Library/Logs/CodexSessionStatus'));
  assert.equal(logDirFor('dsh', { ...base, env: {} }), path.join(home, 'Library/Logs/AgentThings/dsh'));
  assert.equal(
    logDirFor('dsh', { ...base, env: { AGENT_THINGS_LOG_DIR: '/tmp/logs' } }),
    '/tmp/logs',
  );
});

test('未知 harness 明确报错，避免静默写错目录', () => {
  assert.throws(() => dataDirFor('gemini', { ...base, env: {} }), /未知 harness/);
});

test('legacyCodexDataDir 只用于读旧文件', () => {
  assert.equal(legacyCodexDataDir({ ...base, env: {} }), path.join(home, 'Library/Application Support/CodexSessionStatus'));
});
