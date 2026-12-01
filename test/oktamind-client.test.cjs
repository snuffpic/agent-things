'use strict';
// The page half of the OKtaMind plugin, run from the built dist/client.js.
// Here: the bridge that answers the sidebar's fetch / EventSource inside the embedded page (run in a vm with a fake window),
// and apply(ctx) against stand-ins for React and OKtaMind's plugin libraries. The real React tree is exercised in OKtaMind's own end-to-end test.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const { buildPlugin } = require('./oktamind-support.cjs');
const { createPresentation } = require('../src/ui-foundation.cjs');

const plugin = buildPlugin();
test.after(() => plugin.cleanup());
const clientCode = fs.readFileSync(path.join(plugin.pluginDir, 'dist/client.js'), 'utf8');

/** Evaluate dist/client.js the way OKtaMind's module registry does and return the module exports. */
function loadClient(requireImpl) {
  let loaded = null;
  new Function('window', clientCode)({ __ModuleLoader__: { load: module => { loaded = module; } } });
  assert.ok(loaded, 'the bundle registers itself with window.__ModuleLoader__.load');
  assert.equal(loaded.id, 'session-progress');
  assert.equal(typeof loaded.factory, 'function');
  return loaded.factory(requireImpl);
}

// ── A minimal React: enough for the plugin's hooks and elements, no DOM ──
function fakeReact() {
  const hooks = { refs: [] };
  return {
    createElement: (type, props, ...children) => ({ type, props: props || {}, children }),
    Fragment: Symbol('Fragment'),
    useSyncExternalStore: (subscribe, getSnapshot) => getSnapshot(),
    useRef: initial => ({ current: initial }),
    useState: initial => [initial, () => {}],
    useMemo: fn => fn(),
    useCallback: fn => fn,
    useEffect: () => {},
    useLayoutEffect: () => {},
    hooks,
  };
}
function fakeRequire(React, overrides = {}) {
  const ui = { EmbeddedPage: 'EmbeddedPage', Dialog: 'Dialog', DialogContent: 'DialogContent', DialogHeader: 'DialogHeader', DialogTitle: 'DialogTitle', DialogDescription: 'DialogDescription', DialogFooter: 'DialogFooter', Button: 'Button', ...overrides.ui };
  const client = { useCurrentSession: () => ({ id: 's1', title: '会话一' }), ...overrides.client };
  return name => ({ react: React, '@oktamind/plugin-ui': ui, '@oktamind/plugin-client': client })[name] || (() => { throw new Error(`unexpected require ${name}`); })();
}

function fakeCtx({ call } = {}) {
  const registered = [];
  const handlers = new Map();
  const hostCalls = [];
  return {
    registered,
    handlers,
    hostCalls,
    emit: (type, payload, meta = { sessionId: null }) => (handlers.get(type) || []).forEach(handler => handler(payload, meta)),
    ctx: {
      pluginId: 'session-progress',
      slots: {
        inject(slot, factory) { const previous = factory(); registered.push({ slot, ...previous }); return () => {}; },
        register(descriptor, component) { return { descriptor, component }; },
      },
      host: {
        call: async (method, args) => { hostCalls.push({ method, args }); return call ? call(method, args) : { status: 200, body: { items: {} } }; },
        on(type, handler) { handlers.set(type, [...(handlers.get(type) || []), handler]); return () => handlers.set(type, handlers.get(type).filter(item => item !== handler)); },
      },
      session: { id: 's1', title: '会话一' },
    },
  };
}

test('the bundle is a valid OKtaMind client module: id, one-param factory, apply() that returns a teardown', () => {
  const React = fakeReact();
  const exports = loadClient(fakeRequire(React));
  assert.equal(typeof exports.apply, 'function');
  assert.equal(exports.version, JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'package.json'), 'utf8')).version);
  const host = fakeCtx();
  const teardown = exports.apply(host.ctx);
  assert.equal(typeof teardown, 'function');
  teardown();
});

test('apply registers the workbench card and the row mark in the slots the platform provides, and subscribes to the host half', async () => {
  const React = fakeReact();
  const exports = loadClient(fakeRequire(React));
  const host = fakeCtx({ call: async (method) => (method === 'watch' ? { status: 200, body: { items: { s1: { sessionId: 's1', state: 'unfinished', progress: 40, totalTasks: 5, completedTasks: 2 } } } } : { status: 200, body: {} }) });
  exports.apply(host.ctx);
  const byslot = Object.fromEntries(host.registered.map(entry => [entry.slot, entry]));
  assert.deepEqual(Object.keys(byslot).sort(), ['conversation.chat.commandview', 'plugins.bundle.config', 'sidebar.right.pane.tab', 'sidebar.session.row.leading']);
  assert.equal(byslot['sidebar.right.pane.tab'].descriptor.key, 'progress');
  assert.equal(byslot['sidebar.right.pane.tab'].descriptor.title, '进度');
  assert.equal(typeof byslot['sidebar.right.pane.tab'].descriptor.icon, 'function');
  assert.equal(byslot['sidebar.session.row.leading'].descriptor.id, 'progress-mark');
  assert.deepEqual([...host.handlers.keys()].sort(), ['host.reconnected', 'summary']);
  assert.deepEqual(host.hostCalls.map(call => call.method), ['watch'], 'the first thing it does is ask the host half for the summary');

  const Mark = byslot['sidebar.session.row.leading'].component;
  await new Promise(resolve => setImmediate(resolve));
  const shown = Mark({ sessionId: 's1' }).children[0]; // without a Popover in the host the mark is an anchor around the ring button
  assert.equal(shown.props['data-progress-mark'], 's1');
  assert.match(shown.props['aria-label'], /进度 40%.*2 \/ 5/);
  assert.equal(Mark({ sessionId: 'no-progress' }), null, 'a session without progress shows nothing at all');
});

test('pushes update the marks: a summary adds or removes a mark, and a reconnect asks the host half again', async () => {
  const React = fakeReact();
  const exports = loadClient(fakeRequire(React));
  let items = {};
  const host = fakeCtx({ call: async () => ({ status: 200, body: { items } }) });
  exports.apply(host.ctx);
  const Mark = host.registered.find(entry => entry.slot === 'sidebar.session.row.leading').component;
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(Mark({ sessionId: 'a' }), null);
  host.emit('summary', { revision: 2, items: { a: { sessionId: 'a', state: 'completed', progress: 100, totalTasks: 2, completedTasks: 2 } } });
  assert.match(Mark({ sessionId: 'a' }).children[0].props['aria-label'], /进度 100%/);
  host.emit('summary', { revision: 3, items: { a: null } });
  assert.equal(Mark({ sessionId: 'a' }), null, 'a cleared session loses its mark');
  items = { b: { sessionId: 'b', state: 'unfinished', progress: 10, totalTasks: 0, completedTasks: 0 } };
  host.emit('host.reconnected', null);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(host.hostCalls.filter(call => call.method === 'watch').length, 2, 'a reconnect re-reads the summary');
  assert.ok(Mark({ sessionId: 'b' }));
});

test('the ring colours are the ones the shared presentation defines', () => {
  const React = fakeReact();
  const exports = loadClient(fakeRequire(React));
  assert.deepEqual(exports._internals.STATE_COLORS, createPresentation('zh').colors);
});

// ── The bridge that runs inside the embedded page ──
function pageWindow() {
  const target = new EventTarget();
  const posted = [];
  const style = new Map();
  class FakeMessageEvent extends Event {
    constructor(type, init = {}) { super(type); this.data = init.data; this.source = init.source; }
  }
  const window = Object.assign(target, {
    parent: { name: 'parent' },
    oktamindHost: { post: message => posted.push(JSON.parse(JSON.stringify(message))) },
    fetch: async () => { throw new Error('the network must not be used'); },
    syncThemeWithHost: () => { window.themeSynced = (window.themeSynced || 0) + 1; },
    MessageEvent: FakeMessageEvent,
  });
  window.dispatchEvent = EventTarget.prototype.dispatchEvent.bind(target);
  window.addEventListener = EventTarget.prototype.addEventListener.bind(target);
  const attrs = new Map();
  const document = {
    readyState: 'complete',
    getElementById: () => null,
    documentElement: { style: { setProperty: (name, value) => style.set(name, value) }, setAttribute: (name, value) => attrs.set(name, value) },
    addEventListener() {},
  };
  const sandbox = { window, document, Response, URLSearchParams, MessageEvent: FakeMessageEvent, CustomEvent, setTimeout, clearTimeout, Promise, JSON, Error, Array };
  return { window, document, posted, style, attrs, sandbox };
}
function runBridge() {
  const React = fakeReact();
  const { _internals } = loadClient(fakeRequire(React));
  const env = pageWindow();
  vm.runInNewContext(`(${_internals.sidebarBridge.toString()})()`, env.sandbox);
  return { ...env, send: detail => env.window.dispatchEvent(Object.assign(new Event('oktamind-host-message'), { detail })) };
}
const settle = () => new Promise(resolve => setImmediate(resolve));

test('bridge: says ready once, answers the sidebar\'s fetch() through the host, and never touches the network', async () => {
  const page = runBridge();
  assert.deepEqual(page.posted[0], { kind: 'ready' });
  const pending = page.window.fetch('/api/session?conversationId=s1');
  const call = page.posted.find(message => message.kind === 'call');
  assert.deepEqual([call.op, call.args], ['session', { conversationId: 's1' }]);
  page.send({ kind: 'result', id: call.id, response: { status: 200, body: { ok: true, session: { conversationId: 's1' } } } });
  const response = await pending;
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { ok: true, session: { conversationId: 's1' } });

  const save = page.window.fetch('/api/action', { method: 'POST', body: JSON.stringify({ conversationId: 's1', action: 'update', payload: { expectedRevision: 3, record: { state: 'completed', progress: 100, note: '' } } }) });
  const action = page.posted.filter(message => message.kind === 'call')[1];
  assert.deepEqual([action.op, action.args.action, action.args.payload.expectedRevision], ['action', 'update', 3]);
  page.send({ kind: 'result', id: action.id, response: { status: 409, body: { error: '此会话已在其他窗口更新' } } });
  const conflict = await save;
  assert.equal(conflict.status, 409, 'the host half\'s status is what the sidebar sees');
  assert.match((await conflict.json()).error, /其他窗口/);

  const locate = page.window.fetch('/api/locate', { method: 'POST', body: JSON.stringify({ conversationId: 's1', source: { locator: 'x' } }) });
  const located = page.posted.filter(message => message.kind === 'call').at(-1);
  assert.equal(located.op, 'locate');
  page.send({ kind: 'result', id: located.id, response: { status: 200, body: { located: false, message: '暂不支持' } } });
  assert.equal((await (await locate).json()).located, false);

  const unknown = await page.window.fetch('/api/nope');
  assert.equal(unknown.status, 404);
  await assert.rejects(page.window.fetch('https://example.com/x'), /network must not be used/, 'anything that is not /api/ goes to the (blocked) native fetch');
});

test('bridge: init switches the conversation and applies the theme; pushed change events reach every open EventSource', async () => {
  const page = runBridge();
  const received = [];
  page.window.addEventListener('message', event => received.push({ data: event.data, source: event.source }));
  page.send({ kind: 'init', conversationId: 's9', title: '登录页', theme: { mode: 'light', bg: 'rgb(255, 255, 255)', fg: 'rgb(10, 10, 10)', mutedFg: 'rgb(90, 90, 90)', primary: 'rgb(0, 153, 255)', onPrimary: 'rgb(255, 255, 255)' } });
  assert.deepEqual(JSON.parse(JSON.stringify(received[0].data)), { type: 'conversation-change', conversationId: 's9', title: '登录页', allowEmpty: false });
  assert.equal(received[0].source, page.window.parent, 'the sidebar only accepts conversation changes that come from its parent');
  assert.equal(page.window.sidecar.conversationId, 's9');
  assert.equal(page.attrs.get('data-color-mode'), 'light');
  assert.equal(page.style.get('--primary'), 'rgb(0, 153, 255)');
  assert.equal(page.style.get('--at-panel-bg'), 'rgb(255, 255, 255)');
  assert.ok(page.window.themeSynced >= 1, 'the sidebar\'s own theme sync runs after the tokens are set');

  const source = new page.window.EventSource('/session/events?id=s9');
  const events = [];
  source.addEventListener('change', event => events.push(JSON.parse(event.data)));
  page.send({ kind: 'event', event: 'change', data: { conversationId: 's9', progress: 80 } });
  assert.deepEqual(JSON.parse(JSON.stringify(events)), [{ conversationId: 's9', progress: 80 }]);
  source.close();
  page.send({ kind: 'event', event: 'change', data: { conversationId: 's9', progress: 90 } });
  assert.equal(events.length, 1, 'a closed EventSource hears nothing');

  page.send({ kind: 'conversation', conversationId: '', title: '' });
  assert.equal(received.at(-1).data.allowEmpty, true, 'no open session empties the card');
});

test('the sidebar offers pushed only for the active session with a remote', async () => {
  const page = runBridge();
  const choice = { hidden: true };
  page.document.getElementById = id => id === 'choice-pushed' ? choice : null;
  page.send({ kind: 'conversation', conversationId: 's1' });
  const pending = page.window.fetch('/api/session?conversationId=s1');
  const reply = () => page.send({ kind: 'result', id: page.posted.at(-1).id, response: {
    status: 200, body: { session: { conversationId: 's1', projectGit: { hasRemote: true } } },
  } });
  reply();
  await pending;
  assert.equal(choice.hidden, false);
  const later = page.window.fetch('/api/session?conversationId=s1');
  page.send({ kind: 'conversation', conversationId: 's2' });
  reply();
  await later;
  assert.equal(choice.hidden, true);
});

test('bridge: confirm() is routed to the host (a sandboxed page cannot show one), and ticket needs no host round trip', async () => {
  const page = runBridge();
  const answer = page.window.__oktamindConfirm('确定要清除吗？');
  const call = page.posted.find(message => message.op === 'confirm');
  assert.equal(call.args.text, '确定要清除吗？');
  page.send({ kind: 'result', id: call.id, response: { status: 200, body: { confirmed: true } } });
  assert.equal(await answer, true);
  const declined = page.window.__oktamindConfirm('再问一次');
  const second = page.posted.filter(message => message.op === 'confirm')[1];
  page.send({ kind: 'result', id: second.id, response: { status: 200, body: { confirmed: false } } });
  assert.equal(await declined, false);
  await settle();
});

test('the composed page: bridge replaces the preload script, the build rewrote confirm(), and the page does not call confirm() itself', () => {
  const React = fakeReact();
  const { _internals } = loadClient(fakeRequire(React));
  const composed = _internals.composeSidebarHtml('<!DOCTYPE html>\n<html lang="zh-CN">\n<head>\n<script src="/preload.js"></script>\n</head><body></body></html>', { mode: 'light' });
  assert.ok(!composed.includes('/preload.js'));
  assert.match(composed, /<html lang="zh-CN" data-color-mode="light" style="color-scheme:light">/);
  assert.ok(composed.includes('window.oktamindHost'));
  assert.ok(!/<\/script>[\s\S]*<\/script>[\s\S]*<\/script>/.test(composed.replace(/<script>[\s\S]*?<\/script>/g, '')), 'no stray script tags');

  const html = clientCode;
  assert.ok(html.includes('window.__oktamindConfirm(str('), 'the shipped sidebar asks the host to confirm');
  assert.ok(!/[^_.]confirm\(str\(/.test(html), 'and no longer calls the blocked confirm()');
});
