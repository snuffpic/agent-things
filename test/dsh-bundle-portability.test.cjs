'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { buildBundle } = require('../scripts/build-dsh-bundle.cjs');

function collectTextFiles(dir, acc = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name !== 'node_modules') collectTextFiles(full, acc);
    } else if (/\.(cjs|js|mjs|json|yml|md)$/.test(entry.name)) {
      acc.push(full);
    }
  }
  return acc;
}

test('DSH 产物默认落自己的数据根，不含绝对用户路径，也不回落到 Codex 容器', t => {
  const out = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-bundle-portability-'));
  t.after(() => fs.rmSync(out, { recursive: true, force: true }));

  buildBundle({ outDir: out });

  // 1. 产物默认 harness 必须是 dsh（构建期钉死，不依赖调用方设 env）
  const dataDirSource = fs.readFileSync(path.join(out, 'src/data-dir.cjs'), 'utf8');
  assert.match(dataDirSource, /const DEFAULT_HOST = 'dsh';/);

  // 2. 宿主内 ESM 入口显式声明 harness，bin 入口同理
  assert.match(fs.readFileSync(path.join(out, 'lib/index.js'), 'utf8'), /AGENT_THINGS_HOST[^\n]*'dsh'/);
  assert.match(fs.readFileSync(path.join(out, 'bin/dsh-mcp.cjs'), 'utf8'), /AGENT_THINGS_HOST[^\n]*'dsh'/);

  // 3. 任何文件都不许出现绝对用户路径
  for (const file of collectTextFiles(out)) {
    assert.ok(!fs.readFileSync(file, 'utf8').includes('/Users/'), `${path.relative(out, file)} 含绝对用户路径`);
  }

  // 4. 在没有 env 的情况下解析，也必须落在 AgentThings/deepseek
  const built = require(path.join(out, 'src/data-dir.cjs'));
  const resolved = built.dataDirFor(built.detectHost({}));
  assert.match(resolved, /AgentThings[\\/]deepseek$/);
  assert.ok(!resolved.includes('CodexSessionStatus'), `默认目录仍是 Codex 容器：${resolved}`);
});

test('Codex 侧默认目录保持历史位置，不受 DSH 构建影响', () => {
  const { dataDirFor, detectHost } = require('../src/data-dir.cjs');
  assert.equal(detectHost({}), 'codex');
  assert.match(dataDirFor('codex', { env: {}, home: '/Users/example', platform: 'darwin' }), /CodexSessionStatus$/);
});
