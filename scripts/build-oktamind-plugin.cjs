#!/usr/bin/env node
'use strict';
// Builds the installable OKtaMind plugin:
//   outputs/oktamind/session-progress/   the plugin directory (what OKtaMind keeps under its plugins folder)
//   outputs/agent-things-oktamind.zip    the same files as an installable archive (plugin.json at the archive root)
// Both are tracked and rebuilt by `npm run build:bundles`; `npm run verify` fails if they are stale.
// The build is deterministic: sorted entries, fixed archive timestamps, stored (not compressed) members.
// It reads only this repository and writes only the two paths above; nothing under ~/.oktamind is touched.
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const SRC = path.join(ROOT, 'src');
const OUT_ROOT = path.join(ROOT, 'outputs');
const PLUGIN_ID = 'session-progress';
const PLUGIN_DIR = path.join(OUT_ROOT, 'oktamind', PLUGIN_ID);
const ZIP_FILE = path.join(OUT_ROOT, 'agent-things-oktamind.zip');
const SPEC_VERSION = '1.0.0';
const SIDEBAR_HTML = path.join(SRC, 'plugins/things/sidecars/things_board/index.html');
const FOUNDATION_SOURCE = path.join(SRC, 'ui-foundation.cjs');
const CARD_SOURCE = path.join(SRC, 'session-status.js');
const CLIENT_SOURCE = path.join(SRC, 'harnesses/oktamind/oktamind-client.js');
const SKILL_SOURCE = path.join(SRC, 'harnesses/oktamind/SKILL.md');
// The core's write lock needs the macOS launch bridge; the plugin runs in OKtaMind's sandbox, so it ships a portable one under the core's name.
const REPLACED = new Map([[path.join(SRC, 'state-file-lock.cjs'), path.join(SRC, 'harnesses/oktamind/state-file-lock.cjs')]]);
const ENTRIES = [
  path.join(SRC, 'harnesses/oktamind/oktamind-mcp.cjs'),
  path.join(SRC, 'harnesses/oktamind/oktamind-host.cjs'),
];
const HOST_ENTRY = 'src/harnesses/oktamind/oktamind-host.cjs';
const MCP_ENTRY = 'src/harnesses/oktamind/oktamind-mcp.cjs';
const CLIENT_ENTRY = 'dist/client.js';

const CONFIRM_CALL = "if (!confirm(str('clearConfirm'))) return;";
const CONFIRM_REPLACEMENT = "if (!(await window.__oktamindConfirm(str('clearConfirm')))) return;";

const json = value => JSON.stringify(value, null, 2) + '\n';

/** Every file the plugin's Node entries need, following relative require() calls. A replaced file is followed from its replacement. */
function collectNodeFiles(entries) {
  const found = new Map(); // destination (inside src/) -> source file
  const queue = entries.map(file => path.resolve(file));
  const pattern = /require\(\s*['"](\.[^'"]+)['"]\s*\)/g;
  while (queue.length) {
    const wanted = queue.shift();
    const source = REPLACED.get(wanted) || wanted;
    if (found.has(wanted)) continue;
    if (!fs.existsSync(source)) throw new Error(`Missing source file: ${path.relative(ROOT, source)}`);
    found.set(wanted, source);
    const text = fs.readFileSync(source, 'utf8');
    for (const match of text.matchAll(pattern)) {
      const dep = path.resolve(path.dirname(wanted), match[1]);
      if (dep === path.join(ROOT, 'package.json')) continue; // replaced by the plugin's own package.json
      const resolved = ['', '.cjs', '.js', '.json'].map(ext => dep + ext).find(candidate => fs.existsSync(candidate) || REPLACED.has(candidate));
      if (!resolved) throw new Error(`${path.relative(ROOT, source)} requires ${match[1]} which does not exist`);
      if (!resolved.startsWith(SRC + path.sep)) throw new Error(`${path.relative(ROOT, source)} requires ${match[1]} outside src/`);
      if (!found.has(resolved)) queue.push(resolved);
    }
  }
  return found;
}

/** The shared sidebar, adjusted for a sandboxed page that cannot open confirm(): the call is rewritten to ask the host. */
function sidebarHtml() {
  const html = fs.readFileSync(SIDEBAR_HTML, 'utf8');
  if (!html.includes(CONFIRM_CALL)) throw new Error('The sidebar no longer contains the confirm() call this build rewrites; update scripts/build-oktamind-plugin.cjs');
  return html.replace(CONFIRM_CALL, () => CONFIRM_REPLACEMENT);
}

function clientBundle(version) {
  const body = fs.readFileSync(CLIENT_SOURCE, 'utf8');
  const foundationModule = `(function () {\n      var module = { exports: {} };\n      var exports = module.exports;\n${fs.readFileSync(FOUNDATION_SOURCE, 'utf8').trimEnd()}\n      return module.exports;\n    })()`;
  const cardFactory = `(function () {\n${fs.readFileSync(CARD_SOURCE, 'utf8').trimEnd()}\n      return installCodexSessionStatus;\n    })()`;
  const code = [
    'window.__ModuleLoader__.load({',
    `  id: ${JSON.stringify(PLUGIN_ID)},`,
    '  factory: function (require) {',
    '    var module = { exports: {} };',
    '    var exports = module.exports;',
    `    var __AGENT_THINGS_VERSION__ = ${JSON.stringify(version)};`,
    `    var __AGENT_THINGS_SIDEBAR_HTML__ = ${JSON.stringify(sidebarHtml())};`,
    // The compact progress card mounts directly in Shadow DOM on the host page: inline shared presentation and renderer cleanly.
    `    var __AGENT_THINGS_FOUNDATION__ = ${foundationModule};`,
    `    var __AGENT_THINGS_INSTALL_CARD__ = ${cardFactory};`,
    body.trimEnd(),
    '    return module.exports;',
    '  },',
    '  meta: function () { return {}; }',
    '});',
    '',
  ].join('\n');
  // Fail the build, not the page, on a syntax error.
  new (require('node:vm').Script)(code, { filename: CLIENT_ENTRY });
  return code;
}

function manifest(pkg) {
  return {
    $schema: `https://agent-plugins.org/schemas/${SPEC_VERSION}/plugin.schema.json`,
    name: PLUGIN_ID,
    version: pkg.version,
    description: '记录并读取每个会话的进度清单：事项、完成比例与备注；右侧工作台有“进度”卡片，会话列表里有进度的会话前显示小圆环，点开可看精简卡片；输入 /things 在会话里查看，点“更新进度”由后台模型整理事项。',
    author: { name: 'snuffpic' },
    license: pkg.license || 'MIT',
    homepage: pkg.homepage,
    repository: 'https://github.com/snuffpic/agent-things',
    keywords: ['progress', 'checklist', 'session', 'agent-things'],
    extensions: {
      'com.oktamind.plugin': {
        displayName: '会话进度',
        icon: 'icon.svg',
        client: { entry: CLIENT_ENTRY },
        host: { entry: HOST_ENTRY },
      },
    },
  };
}

function mcpConfig() {
  return {
    $schema: `https://agent-plugins.org/schemas/${SPEC_VERSION}/mcp.schema.json`,
    mcpServers: {
      progress: {
        type: 'stdio',
        command: 'node',
        args: ['${PLUGIN_ROOT}/' + MCP_ENTRY],
        env: { AGENT_THINGS_LANG: 'zh' },
        cwd: '${PLUGIN_ROOT}',
      },
    },
  };
}

const ICON_SVG = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none">
  <circle cx="12" cy="12" r="9" stroke="#4176E6" stroke-width="2.2" stroke-opacity="0.25"/>
  <circle cx="12" cy="12" r="9" stroke="#4176E6" stroke-width="2.2" stroke-linecap="round" stroke-dasharray="56.55" stroke-dashoffset="12" transform="rotate(-90 12 12)"/>
  <path d="M8.5 12.2L10.9 14.6L15.8 9.7" stroke="#4176E6" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round"/>
</svg>
`;

/** All plugin files as a sorted Map<relative posix path, Buffer>. */
function collectFiles() {
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  const files = new Map();
  const put = (relative, content) => files.set(relative, Buffer.isBuffer(content) ? content : Buffer.from(content, 'utf8'));
  for (const [destination, source] of collectNodeFiles(ENTRIES)) put(path.relative(ROOT, destination).split(path.sep).join('/'), fs.readFileSync(source));
  put('plugin.json', json(manifest(pkg)));
  put('mcp.json', json(mcpConfig()));
  // src/mcp-stdio.cjs reads ../package.json for the MCP serverInfo version.
  put('package.json', json({ name: PLUGIN_ID, version: pkg.version, private: true, type: 'commonjs', license: pkg.license || 'MIT' }));
  put('icon.svg', ICON_SVG);
  put(`skills/${PLUGIN_ID}/SKILL.md`, fs.readFileSync(SKILL_SOURCE));
  put(CLIENT_ENTRY, clientBundle(pkg.version));
  for (const name of ['LICENSE', 'NOTICE']) if (fs.existsSync(path.join(ROOT, name))) put(name, fs.readFileSync(path.join(ROOT, name)));
  return new Map([...files].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
}

// Self-containment: inside the plugin every require is a Node built-in or a relative path that exists in the plugin.
function assertSelfContained(files) {
  const { builtinModules } = require('node:module');
  const builtin = new Set([...builtinModules, ...builtinModules.map(name => `node:${name}`)]);
  const problems = [];
  for (const [name, content] of files) {
    if (!name.endsWith('.cjs')) continue;
    const text = content.toString('utf8');
    for (const match of text.matchAll(/\brequire\(\s*(['"`])([^'"`]+)\1\s*\)/g)) {
      const spec = match[2];
      if (builtin.has(spec)) continue;
      if (!spec.startsWith('.')) { problems.push(`${name}: third-party dependency ${spec}`); continue; }
      const resolved = path.posix.normalize(path.posix.join(path.posix.dirname(name), spec));
      if (resolved.startsWith('..') || !(files.has(resolved) || files.has(`${resolved}.cjs`) || files.has(`${resolved}.js`) || files.has(`${resolved}.json`))) problems.push(`${name}: ${spec} is not in the plugin`);
    }
    if (/\brequire\(\s*[^'"`\s)]/.test(text)) problems.push(`${name}: dynamic require`);
  }
  if (problems.length) throw new Error(`The plugin is not self-contained:\n${problems.join('\n')}`);
}

// ── Deterministic ZIP (stored members, fixed timestamp, unix 0644 files) ───────────────────────────────────────────
const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();
function crc32(buffer) {
  let crc = 0xffffffff;
  for (let i = 0; i < buffer.length; i += 1) crc = CRC_TABLE[(crc ^ buffer[i]) & 0xff] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}
const DOS_TIME = 0;
const DOS_DATE = (1 << 5) | 1; // 1980-01-01

function createZip(files) {
  const locals = [];
  const central = [];
  let offset = 0;
  for (const [name, data] of files) {
    const nameBuffer = Buffer.from(name, 'utf8');
    const crc = crc32(data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6); // UTF-8 names
    local.writeUInt16LE(0, 8); // stored
    local.writeUInt16LE(DOS_TIME, 10);
    local.writeUInt16LE(DOS_DATE, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(nameBuffer.length, 26);
    locals.push(local, nameBuffer, data);
    const entry = Buffer.alloc(46);
    entry.writeUInt32LE(0x02014b50, 0);
    entry.writeUInt16LE((3 << 8) | 20, 4); // made by: unix
    entry.writeUInt16LE(20, 6);
    entry.writeUInt16LE(0x0800, 8);
    entry.writeUInt16LE(0, 10);
    entry.writeUInt16LE(DOS_TIME, 12);
    entry.writeUInt16LE(DOS_DATE, 14);
    entry.writeUInt32LE(crc, 16);
    entry.writeUInt32LE(data.length, 20);
    entry.writeUInt32LE(data.length, 24);
    entry.writeUInt16LE(nameBuffer.length, 28);
    entry.writeUInt32LE(((0o100644 << 16) >>> 0), 38);
    entry.writeUInt32LE(offset, 42);
    central.push(entry, nameBuffer);
    offset += local.length + nameBuffer.length + data.length;
  }
  const centralBuffer = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(files.size, 8);
  end.writeUInt16LE(files.size, 10);
  end.writeUInt32LE(centralBuffer.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, centralBuffer, end]);
}

function writeTree(directory, files) {
  fs.rmSync(directory, { recursive: true, force: true });
  for (const [name, data] of files) {
    const target = path.join(directory, name);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, data);
  }
}

function build({ pluginDir = PLUGIN_DIR, zipFile = ZIP_FILE } = {}) {
  // Only ever clear a directory that is named like the plugin, never an arbitrary path.
  if (path.basename(pluginDir) !== PLUGIN_ID) throw new Error(`Refusing to clear ${pluginDir}: the output directory must be named ${PLUGIN_ID}`);
  const files = collectFiles();
  assertSelfContained(files);
  writeTree(pluginDir, files);
  fs.mkdirSync(path.dirname(zipFile), { recursive: true });
  fs.writeFileSync(zipFile, createZip(files));
  return { pluginDir, zipFile, files: [...files.keys()] };
}

module.exports = { build, collectFiles, createZip, crc32, PLUGIN_ID, PLUGIN_DIR, ZIP_FILE, CONFIRM_CALL, CONFIRM_REPLACEMENT };

if (require.main === module) {
  const { files } = build();
  console.log(`Built outputs/oktamind/${PLUGIN_ID} (${files.length} files) and outputs/agent-things-oktamind.zip`);
}
