'use strict';
const crypto = require('node:crypto');
const http = require('node:http');

const CDP_PORT = 39222;
const ANTIGRAVITY_CDP_PORT = 29222;
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]']);
const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
// WHATWG Fetch/WebSocket blocks these ports (notably 6665-6669, where Claude Desktop 18+ binds its inspector).
const RESTRICTED_FETCH_PORTS = new Set([
  1, 7, 9, 11, 13, 15, 17, 19, 20, 21, 22, 23, 25, 37, 42, 43, 53, 69, 77, 79,
  87, 95, 101, 102, 103, 104, 109, 110, 111, 113, 115, 117, 119, 123, 135, 137,
  139, 143, 161, 179, 389, 427, 465, 512, 513, 514, 515, 526, 530, 531, 532,
  540, 548, 554, 556, 563, 587, 601, 636, 989, 990, 993, 995, 1719, 1720, 1723,
  2049, 3659, 4045, 4190, 5060, 5061, 6000, 6566, 6665, 6666, 6667, 6668, 6669,
  6697, 10080,
]);

// The endpoint can run code inside Codex, so never follow a target to anywhere but this machine.
function assertLoopback(url, port = CDP_PORT) {
  const parsed = new URL(url);
  if (parsed.protocol !== 'ws:' || !LOOPBACK_HOSTS.has(parsed.hostname) || Number(parsed.port) !== port) {
    throw new Error(`CDP must use a loopback WebSocket on port ${port}`);
  }
  return parsed;
}

function isMainWindow(target) {
  if (target?.type !== 'page' || typeof target.webSocketDebuggerUrl !== 'string') return false;
  try {
    const url = new URL(target.url || '');
    return url.protocol === 'app:' && !/overlay|detached/i.test(decodeURIComponent(url.pathname + url.search + url.hash));
  } catch {
    return false;
  }
}

// Use node:http instead of WHATWG fetch so loopback debug ports such as 6665 are never rejected as "bad port".
function listTargets(port = CDP_PORT, timeoutMs = 3000) {
  return new Promise((resolve, reject) => {
    const request = http.get({ host: '127.0.0.1', port, path: '/json/list', agent: false, timeout: timeoutMs }, response => {
      if (response.statusCode < 200 || response.statusCode >= 300) {
        response.resume();
        reject(new Error('CDP unavailable'));
        return;
      }
      const chunks = [];
      response.on('data', chunk => chunks.push(chunk));
      response.on('end', () => {
        try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); }
        catch (error) { reject(error); }
      });
    });
    request.on('timeout', () => request.destroy(new Error('CDP request timed out')));
    request.on('error', reject);
  });
}

function encodeClientFrame(opcode, payload = Buffer.alloc(0)) {
  const data = Buffer.isBuffer(payload) ? payload : Buffer.from(String(payload), 'utf8');
  const len = data.length;
  let header;
  if (len < 126) {
    header = Buffer.alloc(2);
    header[1] = 0x80 | len;
  } else if (len < 65536) {
    header = Buffer.alloc(4);
    header[1] = 0x80 | 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.alloc(10);
    header[1] = 0x80 | 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }
  header[0] = 0x80 | (opcode & 0x0f);
  const mask = crypto.randomBytes(4);
  const masked = Buffer.allocUnsafe(len);
  for (let i = 0; i < len; i++) masked[i] = data[i] ^ mask[i & 3];
  return Buffer.concat([header, mask, masked]);
}

// Minimal RFC 6455 loopback client for ports rejected by WHATWG WebSocket (e.g. Claude's 6665).
class LoopbackWebSocket {
  constructor(url) {
    this.readyState = WebSocket.CONNECTING;
    this.listeners = new Map();
    this.socket = null;
    this.buffer = Buffer.alloc(0);
    this.fragments = [];
    this.closed = false;

    const parsed = url instanceof URL ? url : new URL(url);
    const key = crypto.randomBytes(16).toString('base64');
    const expectedAccept = crypto.createHash('sha1').update(key + WS_GUID).digest('base64');
    const req = http.request({
      host: parsed.hostname.replace(/^\[|\]$/g, ''),
      port: Number(parsed.port),
      path: `${parsed.pathname || '/'}${parsed.search || ''}`,
      agent: false,
      headers: {
        Connection: 'Upgrade',
        Upgrade: 'websocket',
        'Sec-WebSocket-Version': '13',
        'Sec-WebSocket-Key': key,
      },
    });
    this.req = req;
    req.on('upgrade', (res, socket, head) => {
      if (res.headers['sec-websocket-accept'] !== expectedAccept) {
        socket.destroy();
        this.fail();
        return;
      }
      this.socket = socket;
      this.readyState = WebSocket.OPEN;
      socket.on('data', chunk => this.onData(chunk));
      socket.on('error', () => this.fail());
      socket.on('close', () => this.finishClose());
      this.emit('open', {});
      if (head?.length) this.onData(head);
    });
    req.on('response', res => {
      res.resume();
      this.fail();
    });
    req.on('error', () => this.fail());
    req.end();
  }

  addEventListener(type, fn, options) {
    if (!this.listeners.has(type)) this.listeners.set(type, new Set());
    const wrapped = options?.once ? event => { this.listeners.get(type)?.delete(wrapped); fn(event); } : fn;
    this.listeners.get(type).add(wrapped);
  }

  emit(type, event) {
    for (const fn of [...(this.listeners.get(type) || [])]) fn(event);
  }

  onData(chunk) {
    this.buffer = this.buffer.length ? Buffer.concat([this.buffer, chunk]) : chunk;
    while (this.buffer.length >= 2) {
      const b0 = this.buffer[0];
      const b1 = this.buffer[1];
      const fin = (b0 & 0x80) !== 0;
      const opcode = b0 & 0x0f;
      const masked = (b1 & 0x80) !== 0;
      let length = b1 & 0x7f;
      let offset = 2;
      if (length === 126) {
        if (this.buffer.length < 4) break;
        length = this.buffer.readUInt16BE(2);
        offset = 4;
      } else if (length === 127) {
        if (this.buffer.length < 10) break;
        length = Number(this.buffer.readBigUInt64BE(2));
        offset = 10;
      }
      const maskSize = masked ? 4 : 0;
      if (this.buffer.length < offset + maskSize + length) break;
      let payload = this.buffer.subarray(offset + maskSize, offset + maskSize + length);
      if (masked) {
        const mask = this.buffer.subarray(offset, offset + 4);
        const unmasked = Buffer.allocUnsafe(length);
        for (let i = 0; i < length; i++) unmasked[i] = payload[i] ^ mask[i & 3];
        payload = unmasked;
      }
      this.buffer = this.buffer.subarray(offset + maskSize + length);
      if (opcode === 0x8) {
        this.close();
        return;
      }
      if (opcode === 0x9) {
        if (this.readyState === WebSocket.OPEN) this.socket?.write(encodeClientFrame(0xA, payload));
        continue;
      }
      if (opcode === 0xA) continue;
      if (opcode === 0x1 || opcode === 0x2 || opcode === 0x0) {
        this.fragments.push(Buffer.from(payload));
        if (fin) {
          const text = Buffer.concat(this.fragments).toString('utf8');
          this.fragments = [];
          this.emit('message', { data: text });
        }
      }
    }
  }

  send(data) {
    if (this.readyState !== WebSocket.OPEN || !this.socket) throw new Error('CDP disconnected');
    this.socket.write(encodeClientFrame(0x1, data));
  }

  fail() {
    if (this.closed) return;
    this.readyState = WebSocket.CLOSED;
    this.emit('error', {});
    this.finishClose();
  }

  finishClose() {
    if (this.closed) return;
    this.closed = true;
    this.readyState = WebSocket.CLOSED;
    this.emit('close', {});
  }

  close() {
    if (this.closed) return;
    const wasOpen = this.readyState === WebSocket.OPEN;
    this.readyState = WebSocket.CLOSING;
    if (wasOpen && this.socket && !this.socket.destroyed) {
      try { this.socket.write(encodeClientFrame(0x8)); } catch {}
    }
    try { this.req?.destroy(); } catch {}
    try { this.socket?.destroy(); } catch {}
    this.finishClose();
  }
}

class CdpSession {
  constructor(target, port = CDP_PORT) {
    this.target = target;
    this.port = port;
    this.pending = new Map();
    this.serial = 0;
    this.socket = null;
    this.onBinding = null;
  }

  async connect() {
    const url = assertLoopback(this.target.webSocketDebuggerUrl, this.port);
    const ws = RESTRICTED_FETCH_PORTS.has(Number(url.port)) ? new LoopbackWebSocket(url) : new WebSocket(url);
    this.socket = ws;
    ws.addEventListener('message', event => {
      let message;
      try { message = JSON.parse(event.data); } catch { return; }
      if (message?.method === 'Runtime.bindingCalled') this.onBinding?.(message.params);
      const request = this.pending.get(message?.id);
      if (!request) return;
      this.pending.delete(message.id);
      clearTimeout(request.timer);
      if (message.error || message.result?.exceptionDetails) request.reject(new Error(
        message.error?.message || message.result.exceptionDetails.exception?.description || message.result.exceptionDetails.text
      ));
      else request.resolve(message.result);
    });
    ws.addEventListener('close', () => this.rejectPending());
    ws.addEventListener('error', () => this.rejectPending());
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        ws.close();
        reject(new Error('CDP handshake timed out'));
      }, 4000);
      const finish = fn => {
        clearTimeout(timer);
        fn();
      };
      ws.addEventListener('open', () => finish(resolve), { once: true });
      ws.addEventListener('error', () => finish(() => reject(new Error('CDP unavailable'))), { once: true });
      ws.addEventListener('close', () => finish(() => reject(new Error('CDP closed'))), { once: true });
    });
    await this.request('Runtime.enable');
  }

  request(method, params = {}, timeoutMs = 5000) {
    if (this.socket?.readyState !== WebSocket.OPEN) return Promise.reject(new Error('CDP disconnected'));
    const id = ++this.serial;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error('CDP request timed out'));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      try {
        this.socket.send(JSON.stringify({ id, method, params }));
      } catch (error) {
        this.pending.delete(id);
        clearTimeout(timer);
        reject(error);
      }
    });
  }

  evaluate(expression) {
    return this.request('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
  }

  rejectPending() {
    for (const request of this.pending.values()) {
      clearTimeout(request.timer);
      request.reject(new Error('CDP disconnected'));
    }
    this.pending.clear();
  }

  close() {
    this.rejectPending();
    this.socket?.close();
    this.socket = null;
  }
}

module.exports = { CDP_PORT, ANTIGRAVITY_CDP_PORT, CdpSession, LoopbackWebSocket, RESTRICTED_FETCH_PORTS, assertLoopback, isMainWindow, listTargets };
