'use strict';
// The build output of the OKtaMind plugin: layout, manifest, MCP config, self-containment, the archive, determinism,
// and that what is committed under outputs/ is what the build produces today.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const zlib = require('node:zlib');
const { build, collectFiles, crc32, PLUGIN_DIR, ZIP_FILE } = require('../scripts/build-oktamind-plugin.cjs');
const { buildPlugin } = require('./oktamind-support.cjs');

const root = path.resolve(__dirname, '..');
const plugin = buildPlugin();
test.after(() => plugin.cleanup());
const read = name => fs.readFileSync(path.join(plugin.pluginDir, name), 'utf8');

/** Reads the archive with its central directory (what an unzipper does), without third-party code. */
function readZip(file) {
  const buffer = fs.readFileSync(file);
  const end = buffer.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  assert.ok(end >= 0, 'end of central directory');
  const count = buffer.readUInt16LE(end + 10);
  let offset = buffer.readUInt32LE(end + 16);
  const entries = new Map();
  for (let i = 0; i < count; i += 1) {
    assert.equal(buffer.readUInt32LE(offset), 0x02014b50);
    const method = buffer.readUInt16LE(offset + 10);
    const crc = buffer.readUInt32LE(offset + 16);
    const size = buffer.readUInt32LE(offset + 24);
    const nameLength = buffer.readUInt16LE(offset + 28);
    const extraLength = buffer.readUInt16LE(offset + 30);
    const commentLength = buffer.readUInt16LE(offset + 32);
    const local = buffer.readUInt32LE(offset + 42);
    const name = buffer.toString('utf8', offset + 46, offset + 46 + nameLength);
    const dataStart = local + 30 + buffer.readUInt16LE(local + 26) + buffer.readUInt16LE(local + 28);
    const raw = buffer.subarray(dataStart, dataStart + buffer.readUInt32LE(offset + 20));
    const data = method === 0 ? raw : zlib.inflateRawSync(raw);
    assert.equal(data.length, size);
    assert.equal(crc32(data), crc, `crc of ${name}`);
    entries.set(name, data);
    offset += 46 + nameLength + extraLength + commentLength;
  }
  return entries;
}

test('the plugin directory has the files OKtaMind looks for, in the places the manifest says', () => {
  const manifest = JSON.parse(read('plugin.json'));
  assert.equal(manifest.name, 'session-progress', 'the id OKtaMind lists as a first-party code plugin');
  assert.equal(manifest.version, JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')).version);
  assert.match(manifest.$schema, /agent-plugins\.org\/schemas\/1\.0\.0\/plugin\.schema\.json$/);
  const extension = manifest.extensions['com.oktamind.plugin'];
  assert.equal(extension.displayName, '会话进度');
  for (const entry of [extension.client.entry, extension.host.entry, extension.icon]) assert.ok(fs.statSync(path.join(plugin.pluginDir, entry)).isFile(), `${entry} exists`);
  assert.deepEqual(Object.keys(manifest).filter(key => !['$schema', 'name', 'version', 'description', 'author', 'homepage', 'repository', 'license', 'keywords', 'extensions'].includes(key)), [], 'only fields the plugin spec allows at the top level');
  assert.equal(typeof manifest.repository, 'string');

  const mcp = JSON.parse(read('mcp.json'));
  const server = mcp.mcpServers.progress;
  assert.equal(server.type, 'stdio');
  assert.equal(server.command, 'node');
  assert.deepEqual(server.args, ['${PLUGIN_ROOT}/src/harnesses/oktamind/oktamind-mcp.cjs']);
  assert.ok(fs.existsSync(path.join(plugin.pluginDir, 'src/harnesses/oktamind/oktamind-mcp.cjs')));

  const skill = read('skills/session-progress/SKILL.md');
  assert.match(skill, /^---\nname: session-progress\ndescription: .+\n---\n/);
  for (const tool of ['get_session_progress', 'update_session_tasks', 'update_session_progress', 'clear_session_progress', 'list_all_session_statuses']) assert.ok(skill.includes(tool), `skill documents ${tool}`);
  assert.ok(!/conversation_id/.test(skill.replace(/不需要、也不能填写会话标识/g, '')), 'the skill does not ask the model for a conversation id');
});

test('self-contained: only Node built-ins and files inside the plugin; the portable lock replaced the macOS one; no repo-only files', () => {
  assert.ok(!fs.existsSync(path.join(plugin.pluginDir, 'src/native-bridge.cjs')));
  assert.ok(!fs.existsSync(path.join(plugin.pluginDir, 'node_modules')));
  assert.ok(!/native-bridge|spawnSync/.test(read('src/state-file-lock.cjs')), 'the lock does not need the launch bridge');
  assert.equal(read('src/state-file-lock.cjs'), fs.readFileSync(path.join(root, 'src/harnesses/oktamind/state-file-lock.cjs'), 'utf8'));
  for (const name of plugin.files.filter(file => file.endsWith('.cjs'))) {
    const text = read(name);
    for (const match of text.matchAll(/\brequire\(\s*(['"])([^'"]+)\1\s*\)/g)) {
      if (match[2].startsWith('node:') || match[2].startsWith('.')) continue;
      assert.fail(`${name} requires ${match[2]}`);
    }
  }
  assert.ok(!plugin.files.some(file => /^(test|scripts|outputs|packages|mods|bin|native)\//.test(file)));
});

test('every Node file in the plugin loads (no missing relative require) without touching the data directory', () => {
  const { execFileSync } = require('node:child_process');
  for (const file of ['src/harnesses/oktamind/oktamind-adapter.cjs', 'src/harnesses/oktamind/oktamind-service.cjs', 'src/harnesses/oktamind/oktamind-host.cjs']) {
    execFileSync(process.execPath, ['-e', `require(${JSON.stringify(path.join(plugin.pluginDir, file))})`], { cwd: plugin.root, env: { ...process.env, PLUGIN_DATA: '/nonexistent/should-not-be-created' } });
  }
  assert.ok(!fs.existsSync('/nonexistent'));
});

test('the client bundle is one script that registers a module and has the sidebar and its bridge inside', () => {
  const code = read('dist/client.js');
  assert.match(code, /^window\.__ModuleLoader__\.load\(\{\n  id: "session-progress",/);
  assert.ok(code.length < 8 * 1024 * 1024, 'under the 8 MB OKtaMind allows for a client entry');
  assert.ok(code.includes('oktamindHost'), 'bridge to the embedded page');
  assert.ok(code.includes('btnSaveRecord'), 'the shared sidebar markup');
  assert.ok(!/\beval\(|new Function\(/.test(code), 'OKtaMind pages have no unsafe-eval');
  assert.ok(!/require\(['"](?!react|@oktamind\/plugin-)/.test(code.replace(/var __AGENT_THINGS_SIDEBAR_HTML__ = .*\n/, '')), 'the client only requires modules OKtaMind shares with plugins');
});

test('the archive has plugin.json at its root and exactly the directory\'s files', () => {
  const entries = readZip(plugin.zipFile);
  assert.ok(entries.has('plugin.json'), 'OKtaMind looks for plugin.json at the archive root');
  assert.deepEqual([...entries.keys()], [...entries.keys()].sort(), 'entries are sorted');
  assert.deepEqual([...entries.keys()], plugin.files);
  for (const [name, data] of entries) assert.deepEqual(data, fs.readFileSync(path.join(plugin.pluginDir, name)), name);
  assert.ok(![...entries.keys()].some(name => name.startsWith('/') || name.includes('..') || name.endsWith('/')));
});

test('the build is deterministic: two builds are byte for byte the same, in the directory and in the archive', () => {
  const second = buildPlugin();
  try {
    assert.deepEqual(fs.readFileSync(second.zipFile), fs.readFileSync(plugin.zipFile));
    assert.deepEqual(second.files, plugin.files);
    for (const name of plugin.files) assert.deepEqual(fs.readFileSync(path.join(second.pluginDir, name)), fs.readFileSync(path.join(plugin.pluginDir, name)), name);
  } finally { second.cleanup(); }
});

test('the build refuses to clear a directory that is not named like the plugin', () => {
  assert.throws(() => build({ pluginDir: path.join(plugin.root, 'something-else'), zipFile: path.join(plugin.root, 'x.zip') }), /Refusing to clear/);
});

test('what is committed under outputs/ is what the build produces now (npm run verify checks the same with git diff)', () => {
  const fresh = collectFiles();
  for (const [name, data] of fresh) {
    const committed = path.join(PLUGIN_DIR, name);
    assert.ok(fs.existsSync(committed), `outputs/oktamind/session-progress/${name} is committed`);
    assert.deepEqual(fs.readFileSync(committed), data, `${name} is stale; run npm run build:bundles`);
  }
  const onDisk = [];
  const walk = (dir, prefix = '') => { for (const entry of fs.readdirSync(dir, { withFileTypes: true })) { const rel = prefix ? `${prefix}/${entry.name}` : entry.name; if (entry.isDirectory()) walk(path.join(dir, entry.name), rel); else onDisk.push(rel); } };
  walk(PLUGIN_DIR);
  assert.deepEqual(onDisk.sort(), [...fresh.keys()], 'no leftover files from an older build');
  assert.deepEqual(readZip(ZIP_FILE).size, fresh.size);
  assert.deepEqual(fs.readFileSync(ZIP_FILE), fs.readFileSync(plugin.zipFile), 'the committed archive is the one the build makes');
});
