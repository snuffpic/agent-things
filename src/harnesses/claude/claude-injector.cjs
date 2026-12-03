'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const { CdpSession, listTargets } = require('../../cdp.cjs');
const { installClaudeHost } = require('./claude-host-helper.cjs');
const execute = promisify(execFile);
const APP = '/Applications/Claude.app';
const REQUIREMENT = 'identifier "com.anthropic.claudefordesktop" and anchor apple generic and certificate leaf[subject.OU] = "Q6L2SF6YDW"';
const DEFAULT_INSPECTOR_PORTS = [6665, 9229];

async function verifyClaudeProcess(pid, run) {
  const { stdout } = await run('/bin/ps', ['-p', String(pid), '-o', 'uid=,comm='], { timeout: 2000 });
  const match = stdout.trim().match(/^(\d+)\s+(.+)$/);
  if (!match || Number(match[1]) !== process.getuid() || match[2] !== `${APP}/Contents/MacOS/Claude`) throw new Error('连接目标属于其他进程，未确认 Claude 身份');
  await run('/usr/bin/codesign', ['--verify', '--strict', `-R=${REQUIREMENT}`, APP], { timeout: 5000 });
}

async function inspectorOwner({ execute: run = execute, port = 9229 } = {}) {
  let output;
  try { output = (await run('/usr/sbin/lsof', ['-t', '-nP', `-iTCP:${port}`, '-sTCP:LISTEN'], { timeout: 2000 })).stdout; }
  catch (error) { if (error.code === 1) return null; throw error; }
  const pids = [...new Set(output.trim().split(/\s+/).filter(Boolean))];
  if (pids.length === 0) return null;
  if (pids.length !== 1 || !/^\d+$/.test(pids[0])) throw new Error('调试端口归属不明确');
  const pid = Number(pids[0]);
  await verifyClaudeProcess(pid, run);
  return pid;
}

function parseLoopbackPorts(lsofOutput) {
  const ports = new Set();
  for (const line of String(lsofOutput || '').split(/\r?\n/)) {
    if (!line.startsWith('n')) continue;
    const match = line.slice(1).trim().match(/^(?:127\.0\.0\.1|\[::1\]|localhost):(\d+)$/i);
    if (!match) continue;
    const port = Number(match[1]);
    if (Number.isInteger(port) && port > 0 && port <= 65535) ports.add(port);
  }
  return [...ports];
}

async function listClaudeLoopbackPorts(run) {
  let output;
  try {
    output = (await run('/usr/sbin/lsof', ['-Fpn', '-nP', '-iTCP', '-sTCP:LISTEN', '-a', '-c', 'Claude'], { timeout: 2000 })).stdout;
  } catch (error) {
    if (error.code === 1) return [];
    throw error;
  }
  return parseLoopbackPorts(output);
}

async function findInspector({ execute: run = execute, list = listTargets, ports = DEFAULT_INSPECTOR_PORTS } = {}) {
  const checked = new Set();
  const tryPort = async port => {
    if (checked.has(port)) return null;
    checked.add(port);
    let pid;
    try {
      pid = await inspectorOwner({ execute: run, port });
    } catch {
      // Another local process may occupy a default port; never contact it and keep searching.
      return null;
    }
    if (!pid) return null;
    let targets;
    try {
      targets = await list(port, 2000);
    } catch {
      return null;
    }
    if (!Array.isArray(targets) || targets.length !== 1 || targets[0].type !== 'node') return null;
    if (await inspectorOwner({ execute: run, port }) !== pid) throw new Error('Claude 调试目标已变化');
    return { pid, port, target: targets[0] };
  };

  for (const port of ports) {
    const match = await tryPort(port);
    if (match) return match;
  }
  for (const port of await listClaudeLoopbackPorts(run)) {
    const match = await tryPort(port);
    if (match) return match;
  }
  return null;
}

class ClaudeInjector {
  constructor({ stateFile, root = path.resolve(__dirname, '../../..'), run = execute, list = listTargets } = {}) {
    this.stateFile = stateFile; this.root = root; this.run = run; this.list = list;
    this.attachedPid = null; this.busy = false; this.status = { state: 'waiting' };
  }
  async scan() {
    if (this.busy) return this.status;
    this.busy = true;
    try {
      const heartbeatFile = path.join(path.dirname(this.stateFile), 'attachment-host.json');
      if (!this.attachedPid && fs.existsSync(heartbeatFile)) {
        const heartbeat = JSON.parse(fs.readFileSync(heartbeatFile, 'utf8'));
        if (Number.isInteger(heartbeat.pid) && !heartbeat.stopped && Date.now() - heartbeat.checkedAt < 5000) {
          try { await verifyClaudeProcess(heartbeat.pid, this.run); this.attachedPid = heartbeat.pid; }
          catch { /* The old host may have exited during a client update. */ }
        }
      }
      if (this.attachedPid) {
        if (fs.existsSync(heartbeatFile)) {
          const heartbeat = JSON.parse(fs.readFileSync(heartbeatFile, 'utf8'));
          if (heartbeat.pid === this.attachedPid && !heartbeat.stopped && Date.now() - heartbeat.checkedAt < 5000) {
            return this.status = { state: heartbeat.error ? 'error' : 'attached', pid: this.attachedPid,
              mounted: (heartbeat.views || []).reduce((count, view) => count + (view.mounted || 0), 0), ...(heartbeat.error ? { error: heartbeat.error } : {}) };
          }
        }
        try {
          const { stdout } = await this.run('/bin/ps', ['-p', String(this.attachedPid), '-o', 'comm='], { timeout: 2000 });
          if (stdout.trim() === `${APP}/Contents/MacOS/Claude`) return this.status;
        } catch { /* The previously attached app exited. */ }
        this.attachedPid = null;
      }
      const found = await findInspector({ execute: this.run, list: this.list });
      if (!found) return this.status = { state: 'manual-debugger-required' };
      const { pid, port, target } = found;
      const session = new CdpSession(target, port);
      try {
        await session.connect();
        const response = await session.evaluate(`(() => {
          if(process.pid!==${pid})throw new Error('Claude 进程身份已变化');
          return (${installClaudeHost.toString()})(${JSON.stringify({ root: this.root, credentialFile: `${this.stateFile}.http.json` })});
        })()`);
        if (!response.result?.value?.installed) throw new Error('Claude 插件加载失败');
        this.attachedPid = pid;
        this.status = { state: 'attached', pid };
      } finally {
        try {
          if (session.socket?.readyState === WebSocket.OPEN) await session.evaluate(`(() => {
            const {Menu}=process.getBuiltinModule('module').createRequire(process.execPath)('electron');
            const clear=menu=>{for(const item of menu?.items??[]){if(typeof item.label==='string'&&item.label.startsWith('Enable Main Process Debugger'))item.checked=false;if(item.submenu)clear(item.submenu);}};
            clear(Menu.getApplicationMenu());setTimeout(()=>process.getBuiltinModule('inspector').close(),150);return true;
          })()`);
        } finally { session.close(); }
      }
      return this.status;
    } catch (error) { this.status = { state: 'error', error: error.message }; return this.status; }
    finally {
      this.busy = false;
      const file = path.join(path.dirname(this.stateFile), 'attachment.json');
      fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
      const temporary = `${file}.${process.pid}.tmp`;
      fs.writeFileSync(temporary, JSON.stringify({ ...this.status, checkedAt: new Date().toISOString() }), { mode: 0o600 }); fs.renameSync(temporary, file);
    }
  }
}
module.exports = { ClaudeInjector, DEFAULT_INSPECTOR_PORTS, findInspector, inspectorOwner, parseLoopbackPorts, APP };
