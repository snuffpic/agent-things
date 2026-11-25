'use strict';
// Shared helpers for the OKtaMind plugin tests: build the plugin into a temp directory, start its MCP server,
// and give its host half a fake `ctx` that records what the host would do (remote methods, pushed events, cleanup).
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const readline = require('node:readline');
const { build } = require('../scripts/build-oktamind-plugin.cjs');

const SESSION_META_KEY = 'com.oktamind/sessionId';

function tempDir(prefix) { return fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix))); }

/** Builds the plugin into a fresh temp directory. Returns { root, pluginDir, zipFile, files, cleanup }. */
function buildPlugin() {
  const root = tempDir('agent-things-oktamind-');
  const pluginDir = path.join(root, 'session-progress');
  const zipFile = path.join(root, 'plugin.zip');
  const result = build({ pluginDir, zipFile });
  return { root, pluginDir, zipFile, files: result.files, cleanup: () => fs.rmSync(root, { recursive: true, force: true }) };
}

/** A stdio MCP client for the plugin's server. PLUGIN_DATA is the ledger directory, as OKtaMind injects it. */
function startMcp(pluginDir, dataDir) {
  const child = spawn(process.execPath, [path.join(pluginDir, 'src/harnesses/oktamind/oktamind-mcp.cjs')], {
    cwd: pluginDir,
    env: { ...process.env, PLUGIN_DATA: dataDir, PLUGIN_ROOT: pluginDir, AGENT_THINGS_LANG: 'zh' },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  const waiting = new Map();
  let serial = 0;
  let stderr = '';
  child.stderr.on('data', chunk => { stderr += chunk; });
  readline.createInterface({ input: child.stdout }).on('line', line => {
    const message = JSON.parse(line);
    const entry = waiting.get(message.id);
    if (entry) { waiting.delete(message.id); entry(message); }
  });
  const request = (method, params = {}) => new Promise((resolve, reject) => {
    const id = ++serial;
    const timer = setTimeout(() => reject(new Error(`MCP ${method} timed out; stderr: ${stderr}`)), 15000);
    waiting.set(id, message => { clearTimeout(timer); resolve(message); });
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
  });
  return {
    child,
    request,
    async initialize() { return request('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '0' } }); },
    async tools() { return (await request('tools/list')).result.tools; },
    /** Calls a tool as OKtaMind does: the session id travels in _meta. Returns { isError, text, data }. */
    async call(name, args, sessionId) {
      const response = await request('tools/call', { name, arguments: args, ...(sessionId ? { _meta: { [SESSION_META_KEY]: sessionId } } : {}) });
      const result = response.result || {};
      const text = result.content?.[0]?.text ?? '';
      let data = null;
      try { data = JSON.parse(text); } catch { /* error text */ }
      return { isError: result.isError === true, text, data, response };
    },
    stop() { child.stdin.end(); child.kill(); },
    stderr: () => stderr,
  };
}

/** A fake host `ctx` for the plugin's host half. */
function fakeHostContext({ dataDir, pluginId = 'session-progress' }) {
  const methods = new Map();
  const events = [];
  const cleanups = [];
  const warnings = [];
  const state = { disposed: false, emitError: null };
  // Stand-ins for the host's `ctx.commands` and `ctx.sideAsk` (contract H1 / H4): what the plugin registered, and what it asked the model.
  const commands = new Map();
  const sideAsk = { calls: [], reply: null, startError: null, models: [], listError: null, disposed: 0 };
  const ctx = {
    pluginId,
    dataDir,
    logger: { info() {}, warn: (...args) => warnings.push(args.join(' ')), error: (...args) => warnings.push(args.join(' ')) },
    remote: {
      register(name, handler) { methods.set(name, handler); return () => methods.delete(name); },
      list: () => [...methods.keys()].sort(),
    },
    events: {
      emit(type, payload, options = {}) {
        if (state.disposed) throw Object.assign(new Error('disposed'), { code: 'PLUGIN_SCOPE_DISPOSED' });
        if (state.emitError) throw state.emitError;
        // The real host sends JSON, so a copy here keeps the test honest about what survives the trip.
        events.push({ type, payload: JSON.parse(JSON.stringify(payload ?? null)), sessionId: options.sessionId ?? null });
      },
    },
    commands: {
      async register(command) { commands.set(command.name, command); },
    },
    sideAsk: {
      start(input) {
        sideAsk.calls.push(input);
        if (sideAsk.startError) throw sideAsk.startError;
        const result = Promise.resolve().then(() => (typeof sideAsk.reply === 'function' ? sideAsk.reply(input) : sideAsk.reply));
        result.catch(() => {});
        return { result, dispose() { sideAsk.disposed += 1; } };
      },
      async listModels() {
        if (sideAsk.listError) throw sideAsk.listError;
        return sideAsk.models;
      },
    },
    effect(setup) { cleanups.push(setup()); },
  };
  return {
    ctx,
    events,
    warnings,
    state,
    methods,
    commands,
    sideAsk,
    /** Calls a remote method like OKtaMind's plugin_host_call would (JSON in, JSON out, sessionId and the user action in the call context). */
    async call(method, args = {}, sessionId = null, userAction = 'user-action-1') {
      const handler = methods.get(method);
      if (!handler) throw new Error(`no remote method ${method}`);
      const result = await handler(JSON.parse(JSON.stringify(args)), { pluginId, method, sessionId, userAction, signal: undefined });
      return JSON.parse(JSON.stringify(result ?? null));
    },
    /** Runs a registered slash command like the host does when the user sends `/<name> <rawInput>`. */
    async runCommand(name, rawInput = '', sessionId = 's1', userAction = 'user-action-1') {
      const command = commands.get(name);
      if (!command) throw new Error(`no command ${name}`);
      return command.handler({ sessionId, rawInput, signal: undefined, attachments: [], userAction });
    },
    dispose() { state.disposed = true; for (const cleanup of cleanups.splice(0)) cleanup(); },
    take(type) { return events.filter(event => event.type === type); },
  };
}

async function waitFor(check, { timeout = 8000, step = 25 } = {}) {
  const deadline = Date.now() + timeout;
  for (;;) {
    const value = check();
    if (value) return value;
    if (Date.now() > deadline) throw new Error('waitFor timed out');
    await new Promise(resolve => setTimeout(resolve, step));
  }
}

module.exports = { SESSION_META_KEY, tempDir, buildPlugin, startMcp, fakeHostContext, waitFor };
