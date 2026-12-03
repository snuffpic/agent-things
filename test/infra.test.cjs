'use strict';
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const http = require('node:http');
const { test } = require('node:test');
const { assertLoopback, isMainWindow, listTargets, LoopbackWebSocket, RESTRICTED_FETCH_PORTS } = require('../src/cdp.cjs');

test('CDP only accepts loopback WebSockets on the expected port', () => {
  assert.doesNotThrow(() => assertLoopback('ws://127.0.0.1:39222/devtools/page/x'));
  assert.doesNotThrow(() => assertLoopback('ws://localhost:39222/devtools/page/x'));
  for (const url of [
    'ws://192.168.1.5:39222/x',
    'ws://evil.example:39222/x',
    'ws://127.0.0.1:9222/x',
    'wss://127.0.0.1:39222/x',
    'http://127.0.0.1:39222/x',
    'ws://127.0.0.1.evil.example:39222/x'
  ]) {
    assert.throws(() => assertLoopback(url), /loopback/, url);
  }
});

test('only app windows count as main windows', () => {
  const page = (url, extra = {}) => ({ type: 'page', url, webSocketDebuggerUrl: 'ws://127.0.0.1:39222/x', ...extra });
  assert.equal(isMainWindow(page('app://-/index.html?hostId=local')), true);
  assert.equal(isMainWindow(page('app://-/index.html?overlay=1')), false);
  assert.equal(isMainWindow(page('app://-/detached-window.html')), false);
  assert.equal(isMainWindow(page('https://example.com/')), false);
  assert.equal(isMainWindow(page('app://-/index.html', { type: 'webview' })), false);
  assert.equal(isMainWindow(page('app://-/index.html', { webSocketDebuggerUrl: undefined })), false);
  assert.equal(isMainWindow(page('not a url')), false);
});

test('listTargets and LoopbackWebSocket speak RFC 6455 over node:http without WHATWG bad-port limits', async t => {
  assert.equal(RESTRICTED_FETCH_PORTS.has(6665), true);
  const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
  const sendServerFrame = (socket, opcode, text, fin = true) => {
    const data = Buffer.from(text, 'utf8');
    let header;
    if (data.length < 126) {
      header = Buffer.from([(fin ? 0x80 : 0x00) | opcode, data.length]);
    } else {
      header = Buffer.alloc(4);
      header[0] = (fin ? 0x80 : 0x00) | opcode;
      header[1] = 126;
      header.writeUInt16BE(data.length, 2);
    }
    socket.write(Buffer.concat([header, data]));
  };
  const decodeClientFrames = buffer => {
    const frames = [];
    let offset = 0;
    while (offset + 2 <= buffer.length) {
      const opcode = buffer[offset] & 0x0f;
      let length = buffer[offset + 1] & 0x7f;
      let pos = offset + 2;
      if (length === 126) {
        if (pos + 2 > buffer.length) break;
        length = buffer.readUInt16BE(pos);
        pos += 2;
      }
      if (pos + 4 + length > buffer.length) break;
      const mask = buffer.subarray(pos, pos + 4);
      const masked = buffer.subarray(pos + 4, pos + 4 + length);
      const out = Buffer.allocUnsafe(length);
      for (let i = 0; i < length; i++) out[i] = masked[i] ^ mask[i & 3];
      frames.push({ opcode, text: out.toString('utf8') });
      offset = pos + 4 + length;
    }
    return { frames, rest: buffer.subarray(offset) };
  };

  let receivedLarge = '';
  let sawPong = false;
  const upgradedSockets = new Set();
  const server = http.createServer((req, res) => {
    if (req.url === '/json/list') {
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify([{ type: 'node', webSocketDebuggerUrl: `ws://127.0.0.1:${server.address().port}/insp` }]));
      return;
    }
    res.statusCode = 404;
    res.end();
  });
  server.on('upgrade', (req, socket) => {
    upgradedSockets.add(socket);
    socket.once('close', () => upgradedSockets.delete(socket));
    const accept = crypto.createHash('sha1').update(req.headers['sec-websocket-key'] + WS_GUID).digest('base64');
    socket.write(
      `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`
    );
    let buf = Buffer.alloc(0);
    socket.on('data', chunk => {
      buf = Buffer.concat([buf, chunk]);
      const parsed = decodeClientFrames(buf);
      buf = parsed.rest;
      for (const frame of parsed.frames) {
        if (frame.opcode === 0xA) sawPong = true;
        if (frame.opcode === 0x1) {
          receivedLarge = frame.text;
          // Reply with a ping + a 2-part fragmented message
          sendServerFrame(socket, 0x9, 'hb', true);
          sendServerFrame(socket, 0x1, '{"ok":', false);
          sendServerFrame(socket, 0x0, 'true}', true);
        }
      }
    });
  });

  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => {
    for (const s of upgradedSockets) s.destroy();
    server.close(resolve);
    server.closeAllConnections();
  }));
  const port = server.address().port;

  const targets = await listTargets(port, 2000);
  assert.equal(targets.length, 1);
  assert.equal(targets[0].type, 'node');

  const ws = new LoopbackWebSocket(targets[0].webSocketDebuggerUrl);
  await new Promise((resolve, reject) => {
    ws.addEventListener('open', resolve, { once: true });
    ws.addEventListener('error', () => reject(new Error('ws open failed')), { once: true });
  });
  const bigPayload = JSON.stringify({ id: 1, pad: 'x'.repeat(20000) });
  const replyPromise = new Promise(resolve => ws.addEventListener('message', e => resolve(e.data), { once: true }));
  ws.send(bigPayload);
  const reply = await replyPromise;
  assert.equal(reply, '{"ok":true}');
  assert.equal(receivedLarge, bigPayload);
  ws.close();
  await new Promise(resolve => setTimeout(resolve, 30));
  assert.equal(sawPong, true);
});
