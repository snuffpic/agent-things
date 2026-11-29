'use strict';
// The page half of the OKtaMind parity features, run from the built dist/client.js against stand-ins for React, @oktamind/plugin-ui
// (Popover, EmbeddedPage …) and ctx (slots, host, workbench). test/oktamind-react-harness.cjs gives the stand-in React real hook semantics,
// so clicks, state, effects and re-renders after a push or a theme change are the plugin's own code running.
// The card inside the embedded page is driven in a vm (compactBridge) with a recording stand-in for the shared card renderer.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const { buildPlugin } = require('./oktamind-support.cjs');
const { createHarness, findAll, fakeEvent, settle } = require('./oktamind-react-harness.cjs');

const plugin = buildPlugin();
test.after(() => plugin.cleanup());
const clientCode = fs.readFileSync(path.join(plugin.pluginDir, 'dist/client.js'), 'utf8');

function loadClient(requireImpl) {
  let loaded = null;
  new Function('window', clientCode)({ __ModuleLoader__: { load: module => { loaded = module; } } });
  return loaded.factory(requireImpl);
}

/** Everything the plugin needs from the host, with the hooks real React semantics and recording UI stand-ins. */
function setup({ withPopover = true, withWorkbench = true, hostCall } = {}) {
  const { React, mount } = createHarness();
  const h = React.createElement;
  const pages = []; // every EmbeddedPage that was drawn: { html, title, posted, props }
  const ui = {
    EmbeddedPage: (props) => {
      let page = pages.find(item => item.handleRef === props.handleRef);
      if (!page) { page = { handleRef: props.handleRef, posted: [] }; pages.push(page); }
      Object.assign(page, { html: props.html, title: props.title, onMessage: props.onMessage });
      props.handleRef.current = { post: message => page.posted.push(JSON.parse(JSON.stringify(message))) };
      return h('EmbeddedPage', { 'data-title': props.title });
    },
    Button: 'Button', Dialog: 'Dialog', DialogContent: 'DialogContent', DialogHeader: 'DialogHeader', DialogTitle: 'DialogTitle', DialogDescription: 'DialogDescription', DialogFooter: 'DialogFooter',
  };
  if (withPopover) {
    // Radix keeps the content out of the tree while closed; the trigger is what calls onOpenChange.
    ui.Popover = (props) => h('Popover', { open: props.open, onOpenChange: props.onOpenChange },
      ...[].concat(props.children).filter(child => child && (child.type !== ui.PopoverContent || props.open)));
    ui.PopoverTrigger = (props) => h('PopoverTrigger', { asChild: props.asChild }, props.children);
    ui.PopoverContent = (props) => h('PopoverContent', props, props.children);
  }
  const session = { id: 's1', title: '会话一' };
  const requireImpl = name => ({ react: React, '@oktamind/plugin-ui': ui, '@oktamind/plugin-client': { useCurrentSession: () => session } })[name];
  const exports = loadClient(requireImpl);
  const registered = [];
  const handlers = new Map();
  const hostCalls = [];
  const opened = [];
  const ctx = {
    pluginId: 'session-progress',
    slots: {
      inject(slot, factory) { registered.push({ slot, ...factory() }); return () => {}; },
      register(descriptor, component) { return { descriptor, component }; },
    },
    host: {
      call: async (method, args) => {
        hostCalls.push({ method, args });
        return hostCall ? hostCall(method, args) : { status: 200, body: { items: {} } };
      },
      on(type, handler) { handlers.set(type, [...(handlers.get(type) || []), handler]); return () => handlers.set(type, handlers.get(type).filter(item => item !== handler)); },
    },
  };
  if (withWorkbench) ctx.workbench = { open: (key, options) => { opened.push({ key, options }); return setup.openResult; } };
  setup.openResult = true;
  const teardown = exports.apply(ctx);
  const component = slot => registered.find(entry => entry.slot === slot).component;
  const descriptor = slot => registered.find(entry => entry.slot === slot).descriptor;
  return {
    React, h, mount, pages, ui, ctx, exports, registered, hostCalls, opened, teardown, component, descriptor,
    emit: (type, payload) => (handlers.get(type) || []).forEach(handler => handler(payload, { sessionId: null })),
  };
}
const byProp = (name, value) => node => node.props && (value === undefined ? name in node.props : node.props[name] === value);
const textOf = node => (typeof node === 'string' ? node : Array.isArray(node) ? node.map(textOf).join('') : node && node.children ? textOf(node.children) : '');
const item = (state, progress, extra = {}) => ({ sessionId: 's1', state, progress, totalTasks: 4, completedTasks: 1, ...extra });
const ringColorOf = (root, id) => findAll(root.find(byProp('data-progress-anchor', id)), node => node.type === 'circle').at(-1).props.stroke;

// ── 1. The ring ──────────────────────────────────────────────────────────────────────────────────────────────────────
test('a recorded progress ring stops click-like events so the session row never switches or renames', async () => {
  const t = setup();
  t.emit('summary', { items: { s1: item('unfinished', 25) } });
  const Mark = t.component('sidebar.session.row.leading');
  const root = t.mount(t.h(Mark, { sessionId: 's1' }));
  const anchor = root.find(byProp('data-progress-anchor', 's1'));
  const button = root.find(byProp('data-progress-mark', 's1'));
  assert.equal(button.type, 'button');
  assert.match(button.props['aria-label'], /进度 25%/);
  for (const handler of ['onClick', 'onMouseDown', 'onPointerDown', 'onDoubleClick', 'onKeyDown']) {
    const event = fakeEvent();
    anchor.props[handler](event);
    assert.equal(event.stopped, true, `${handler} on the ring does not reach the row`);
  }
  // the button sits inside the Popover trigger, so a click on it is what opens the panel (and bubbles to the anchor that stops it)
  assert.ok(root.find(node => node.type === 'PopoverTrigger' && node.props.asChild === true && node.children.includes(button)));
  const before = root.find(node => node.type === 'svg');
  root.update(t.h(Mark, { sessionId: 's1', isActive: true }));
  assert.deepEqual(root.find(node => node.type === 'svg'), before);
});

test('an unrecorded session shows an empty ring when selected or hovered and keeps the card open after pointer exit', async () => {
  const t = setup();
  await settle();
  const Mark = t.component('sidebar.session.row.leading');
  const render = props => t.h(Mark, { sessionId: 's2', title: '会话二', ...props });
  const root = t.mount(render({}));
  const ring = () => root.find(byProp('data-progress-mark', 's2'));
  assert.equal(ring(), null);

  root.update(render({ isActive: true }));
  assert.match(ring().props['aria-label'], /未记录进度，点击创建/);
  assert.equal(root.findAll(node => node.type === 'circle').length, 1);
  root.update(render({}));
  assert.equal(ring(), null);

  root.update(render({ isHovered: true }));
  root.find(node => node.type === 'Popover').props.onOpenChange(true);
  root.update(render({}));
  assert.ok(ring());
  assert.ok(root.find(byProp('data-progress-panel', 's2')));
  const page = t.pages.at(-1);
  page.onMessage({ kind: 'ready' });
  assert.equal(page.posted.at(-1).sessionId, 's2');
  root.find(node => node.type === 'Popover').props.onOpenChange(false);
  assert.equal(ring(), null);

  t.emit('summary', { items: { s2: item('unfinished', 25) } });
  assert.match(ring().props['aria-label'], /进度 25%/);
  t.emit('summary', { items: { s2: null } });
  assert.equal(ring(), null);
});

test('the ring reacts like the original button: a faint backdrop on hover and while its panel is open, a press, the accent ring for keyboard focus; it keeps its 18px cell', async () => {
  const t = setup();
  t.emit('summary', { items: { s1: item('unfinished', 25) } });
  const root = t.mount(t.h(t.component('sidebar.session.row.leading'), { sessionId: 's1' }));
  const ring = () => root.find(byProp('data-progress-mark', 's1'));
  assert.equal(ring().props.style.background, 'transparent');
  assert.deepEqual([ring().props.style.width, ring().props.style.height, ring().props.style.margin], [26, 26, -4], 'a bigger hit area without moving the title');
  ring().props.onMouseEnter();
  assert.equal(ring().props.style.background, 'color-mix(in srgb, currentColor 8%, transparent)');
  assert.equal(ring().props['data-hover'], 'true');
  ring().props.onPointerDown();
  assert.equal(ring().props.style.transform, 'scale(.94)');
  ring().props.onPointerUp();
  assert.equal(ring().props.style.transform, 'none');
  ring().props.onMouseLeave();
  assert.equal(ring().props.style.background, 'transparent');
  root.find(node => node.type === 'Popover').props.onOpenChange(true);
  assert.notEqual(ring().props.style.background, 'transparent', 'the backdrop stays while its panel is open');
  ring().props.onFocus({ target: { matches: selector => selector === ':focus-visible' } });
  assert.equal(ring().props.style.outline, '2px solid var(--primary)');
  ring().props.onFocus({ target: { matches: () => false } });
  assert.equal(ring().props.style.outline, 'none', 'a mouse click does not draw the focus ring');
});

test('clicking the ring opens a Popover that is only the card: no padding, border or background of its own, the card width, the original lift', async () => {
  const t = setup();
  t.emit('summary', { items: { s1: item('unfinished', 25) } });
  const root = t.mount(t.h(t.component('sidebar.session.row.leading'), { sessionId: 's1', title: 'OROS项目代码与功能解析' }));
  assert.equal(root.find(byProp('data-progress-panel')), null, 'closed: no panel');
  assert.equal(t.pages.length, 0, 'and no embedded page is loaded for a ring nobody clicked');

  root.find(node => node.type === 'Popover').props.onOpenChange(true); // what Radix's trigger does on click
  const panel = root.find(byProp('data-progress-panel', 's1'));
  assert.ok(panel, 'open: the panel is in the tree');
  for (const handler of ['onClick', 'onMouseDown', 'onPointerDown', 'onDoubleClick', 'onKeyDown']) {
    const event = fakeEvent();
    panel.props[handler](event);
    assert.equal(event.stopped, true, `${handler} inside the panel does not reach the row`);
  }
  assert.equal(panel.props.side, 'right');
  const style = panel.props.style;
  assert.deepEqual([style.width, style.padding, style.border, style.background, style.borderRadius], [340, 0, 0, 'transparent', 20], 'the popover adds no container around the card');
  assert.match(style.boxShadow, /0 16px 54px/, 'dark: the original panel shadow');
  assert.equal(root.find(byProp('data-progress-card', 's1')).props.style.width, 340, 'the frame is exactly the card width (no strip beside it)');
  assert.equal(findAll(root.tree(), node => node.type === 'Button').length, 0, 'no footer button: 在侧栏打开 and × are the card\'s own corner buttons');
  assert.equal(t.pages.length, 1, 'the compact card is an embedded page');
  assert.match(t.pages[0].html, /function installCodexSessionStatus/, 'it carries the shared card renderer');
  assert.match(t.pages[0].html, /createPresentation/, 'and the shared presentation rules');

  const page = t.pages[0];
  page.onMessage({ kind: 'ready' });
  const init = page.posted.at(-1);
  assert.deepEqual([init.kind, init.sessionId, init.title, init.closable, init.openPane], ['init', 's1', 'OROS项目代码与功能解析', true, true], 'the row title is the card title; the card shows × and 在侧栏打开');
  assert.ok(init.maxHeight >= 120, 'the popover passes its height limit (the window minus a margin, like the original panel)');
  page.onMessage({ kind: 'size', height: 99999 });
  assert.equal(root.find(byProp('data-progress-card', 's1')).props.style.height, init.maxHeight + 'px', 'and the frame never grows past it; the card body scrolls instead');

  page.onMessage({ kind: 'call', id: 9, op: 'openPane', args: {} });
  assert.deepEqual(t.opened, [{ key: 'progress', options: { sessionId: 's1' } }], 'contract H3: ctx.workbench.open(key, { sessionId }) with the key of the registered card');
  assert.equal(t.descriptor('sidebar.right.pane.tab').key, 'progress', 'the key opened is the key registered');
  assert.deepEqual(page.posted.find(m => m.kind === 'result' && m.id === 9).response, { status: 200, body: { ok: true } });
  assert.equal(root.find(byProp('data-progress-panel')), null, 'the panel closes after the card is opened in the sidebar');

  root.find(node => node.type === 'Popover').props.onOpenChange(true);
  t.pages.at(-1).onMessage({ kind: 'close' });
  assert.equal(root.find(byProp('data-progress-panel')), null, 'the card\'s × closes the popover');
});

test('light mode uses the original light shadow; when the workbench cannot open (no sidebar on a phone) the card is told why and the panel stays; a host without ctx.workbench offers no 在侧栏打开', async () => {
  const phone = setup();
  phone.ctx.workbench.open = (key, options) => { phone.opened.push({ key, options }); return false; };
  phone.emit('summary', { items: { s1: item('unfinished', 25) } });
  const root = phone.mount(phone.h(phone.component('sidebar.session.row.leading'), { sessionId: 's1' }));
  root.find(node => node.type === 'Popover').props.onOpenChange(true);
  const page = phone.pages[0];
  page.onMessage({ kind: 'call', id: 4, op: 'openPane', args: {} });
  assert.deepEqual(page.posted.find(m => m.kind === 'result' && m.id === 4).response, { status: 409, body: { error: '当前设备没有右侧栏' } });
  assert.ok(root.find(byProp('data-progress-panel')), 'still open');

  const old = setup({ withWorkbench: false });
  old.emit('summary', { items: { s1: item('unfinished', 25) } });
  const oldRoot = old.mount(old.h(old.component('sidebar.session.row.leading'), { sessionId: 's1' }));
  oldRoot.find(node => node.type === 'Popover').props.onOpenChange(true);
  old.pages[0].onMessage({ kind: 'ready' });
  assert.equal(old.pages[0].posted.at(-1).openPane, false);
  assert.equal(old.pages[0].posted.at(-1).title, '会话进度', 'a row without a title falls back to the label');
});

test('a host without Popover still gets a ring that stops events and opens the workbench card', async () => {
  const t = setup({ withPopover: false });
  t.emit('summary', { items: { s1: item('unfinished', 25) } });
  const root = t.mount(t.h(t.component('sidebar.session.row.leading'), { sessionId: 's1' }));
  const anchor = root.find(byProp('data-progress-anchor', 's1'));
  const event = fakeEvent();
  anchor.props.onClick(event);
  assert.equal(event.stopped, true);
  anchor.props.onClickCapture();
  assert.deepEqual(t.opened, [{ key: 'progress', options: { sessionId: 's1' } }]);
});

// ── 2. The /things card ─────────────────────────────────────────────────────────────────────────────────────────────
test('the /things command view is registered under the key "things" and is the bare card: no wrapper border, the session title, 在侧栏打开 in its corner and no ×', async () => {
  const t = setup();
  const descriptor = t.descriptor('conversation.chat.commandview');
  assert.equal(descriptor.key, 'things', 'contract H4: the slot is keyed by the command name');
  const View = t.component('conversation.chat.commandview');
  const root = t.mount(t.h(View, { sessionId: 's1', node: { id: 'n1', name: 'things', rawInput: '', status: 'done', result: { kind: 'success', text: '当前进度 40%' }, createdAt: 1 } }));
  const wrapper = root.find(byProp('data-things-command', 'n1'));
  assert.ok(wrapper);
  for (const key of ['border', 'background', 'borderRadius', 'maxWidth']) assert.equal(key in wrapper.props.style, false, `no ${key} around the card`);
  assert.ok(root.find(byProp('data-progress-card', 's1')), 'the compact card is inside');
  assert.equal(findAll(root.tree(), node => node.type === 'Button').length, 0, 'no footer button');
  assert.equal(t.pages.length, 1);
  t.pages[0].onMessage({ kind: 'ready' });
  const init = t.pages[0].posted.at(-1);
  assert.deepEqual([init.title, init.closable, init.openPane, init.maxHeight], ['会话一', false, true, 0], 'title of the open session; in the conversation the card has no × and no height limit');
  t.pages[0].onMessage({ kind: 'call', id: 2, op: 'openPane', args: {} });
  assert.deepEqual(t.opened, [{ key: 'progress', options: { sessionId: 's1' } }]);
  assert.ok(root.find(byProp('data-progress-card', 's1')), 'the card stays in the conversation after opening the sidebar');

  const failed = t.mount(t.h(View, { sessionId: 's7', node: { id: 'n2', status: 'error', result: { kind: 'error', text: '请先打开一个会话再使用 /things' } } }));
  assert.match(textOf(failed.find(byProp('role', 'alert'))), /请先打开一个会话/);
  const noSession = t.mount(t.h(View, { sessionId: '', node: { id: 'n3', status: 'done' } }));
  assert.equal(noSession.find(byProp('data-progress-card')), null);
});

test('the card page asks the host half through getCard / rpc, answers its messages, and is refreshed by pushes for its own session only', async () => {
  const replies = { getCard: { status: 200, body: { key: 'k', session: {}, analysisState: {}, snapshot: { revision: 3 } } }, rpc: { status: 200, body: { requestId: 'q1', ok: true } } };
  const t = setup({ hostCall: method => replies[method] || { status: 200, body: { items: {} } } });
  const View = t.component('conversation.chat.commandview');
  const root = t.mount(t.h(View, { sessionId: 's1', node: { id: 'n', status: 'done' } }));
  const page = t.pages[0];
  assert.equal(page.title, '会话一', 'the open session\'s title, as the original card shows it');

  page.onMessage({ kind: 'ready' });
  assert.equal(page.posted.at(-1).kind, 'init');
  assert.equal(page.posted.at(-1).sessionId, 's1');
  assert.ok('theme' in page.posted.at(-1));

  page.onMessage({ kind: 'call', id: 1, op: 'card', args: { sessionId: 's1' } });
  page.onMessage({ kind: 'call', id: 2, op: 'rpc', args: { message: { type: 'analyze', requestId: 'q1', key: 'k' } } });
  page.onMessage({ kind: 'call', id: 3, op: 'bogus', args: {} });
  await settle();
  assert.deepEqual(t.hostCalls.filter(call => call.method !== 'watch').map(call => [call.method, call.args]), [['getCard', { sessionId: 's1' }], ['rpc', { message: { type: 'analyze', requestId: 'q1', key: 'k' } }]]);
  assert.deepEqual(page.posted.filter(m => m.kind === 'result').map(m => [m.id, m.response.status]).sort((a, b) => a[0] - b[0]), [[1, 200], [2, 200], [3, 404]]);

  page.onMessage({ kind: 'size', height: 1800 });
  assert.match(JSON.stringify(root.find(byProp('data-progress-card')).props.style), /"height":"1800px"/, 'in the conversation the card shows in full (it was cut at 560px)');
  page.onMessage({ kind: 'size', height: 99999 });
  assert.match(JSON.stringify(root.find(byProp('data-progress-card')).props.style), /"height":"4000px"/, 'only a sanity bound');
  page.onMessage({ kind: 'size', height: 310 });
  assert.match(JSON.stringify(root.find(byProp('data-progress-card')).props.style), /"height":"310px"/);

  const before = page.posted.length;
  t.emit('session', { sessionId: 'someone-else', session: {} });
  await settle();
  assert.equal(page.posted.length, before, 'another session\'s change is not for this card');
  t.emit('session', { sessionId: 's1', session: {} });
  await settle();
  assert.equal(page.posted.at(-1).kind, 'card', 'this session\'s change pushes the card a fresh view (a run started, finished or failed)');
  assert.equal(page.posted.at(-1).payload.snapshot.revision, 3);
  root.unmount();
});

// ── 3. "更新进度" no longer goes through the composer ──────────────────────────────────────────────────────────────────
test('the sidebar\'s update button runs the host half and hands the state back; nothing is put into the composer', async () => {
  const dispatched = [];
  const savedWindow = globalThis.window;
  globalThis.window = { dispatchEvent: event => dispatched.push(event) };
  try {
    const state = { status: 200, body: { ok: true, started: true, session: { conversationId: 's1', analyzing: true, tasks: [] } } };
    const t = setup({ hostCall: (method, args) => (method === 'performAction' ? state : { status: 200, body: { items: {} } }) });
    const Card = t.component('sidebar.right.pane.tab');
    t.mount(t.h(Card, {}));
    const page = t.pages[0];
    page.onMessage({ kind: 'call', id: 5, op: 'action', args: { conversationId: 's1', action: 'analyze', payload: {} } });
    await settle();
    assert.deepEqual(t.hostCalls.filter(call => call.method === 'performAction').map(call => [call.args.sessionId, call.args.action]), [['s1', 'analyze']]);
    assert.equal(page.posted.find(m => m.kind === 'result').response.body.started, true);
    const change = page.posted.find(m => m.kind === 'event');
    assert.equal(change.data.analyzing, true, 'the sidebar learns "updating" at once');
    assert.equal(dispatched.length, 0, 'no prompt is pushed into the input box any more');
  } finally { globalThis.window = savedWindow; }
});

// ── 4. The settings panel ───────────────────────────────────────────────────────────────────────────────────────────
test('the settings panel (plugins.bundle.config, keyed by the plugin id) lists the host\'s models, follows or pins one, and saves through the host half', async () => {
  const payload = {
    settings: { mode: 'background', agentId: '', label: '' },
    models: [{ agentId: 'agent-1', label: 'DeepSeek V4 Flash', provider: 'DeepSeek' }, { agentId: 'agent-2', label: 'Qwen 3', provider: '' }],
    modelsError: '', pinnedAvailable: true,
  };
  const calls = [];
  const t = setup({ hostCall: (method, args) => {
    calls.push([method, args]);
    if (method === 'getSettings') return { status: 200, body: payload };
    if (method === 'saveSettings') return { status: 200, body: { ...payload, settings: { mode: 'pinned', agentId: args.agentId, label: args.label } } };
    return { status: 200, body: { items: {} } };
  } });
  assert.equal(t.descriptor('plugins.bundle.config').key, 'session-progress', 'keyed by the plugin\'s own id');
  const root = t.mount(t.h(t.component('plugins.bundle.config'), {}));
  await settle();
  const select = () => root.find(node => node.type === 'select');
  assert.deepEqual(calls.find(call => call[0] === 'getSettings'), ['getSettings', {}]);
  assert.equal(select().props.value, '__background__', 'default: follow the host\'s background models');
  assert.deepEqual(select().children.map(textOf), ['跟随后台默认（与会话标题生成相同）', 'DeepSeek V4 Flash · DeepSeek', 'Qwen 3']);
  const saveButton = () => root.find(node => node.type === 'Button' && textOf(node) === '保存');
  assert.equal(saveButton().props.disabled, true, 'nothing to save yet');
  assert.match(saveButton().props.className, /font-normal/);

  select().props.onChange({ target: { value: 'agent-2' } });
  assert.equal(saveButton().props.disabled, false);
  saveButton().props.onClick();
  await settle();
  assert.deepEqual(calls.at(-1), ['saveSettings', { mode: 'pinned', agentId: 'agent-2', label: 'Qwen 3' }]);
  assert.match(textOf(root.tree()), /已保存，下次更新进度时生效/);
  assert.equal(select().props.value, 'agent-2');
  assert.equal(saveButton().props.disabled, true);

  select().props.onChange({ target: { value: '__background__' } });
  saveButton().props.onClick();
  await settle();
  assert.deepEqual(calls.at(-1), ['saveSettings', { mode: 'background' }]);

  root.find(node => node.type === 'Button' && textOf(node) === '刷新模型').props.onClick();
  await settle();
  assert.equal(calls.filter(call => call[0] === 'getSettings').length, 2, 'refresh asks the host half for the models again');
});

test('the settings panel shows a pinned model that is no longer offered, and reports a failed load or save', async () => {
  const gone = { settings: { mode: 'pinned', agentId: 'agent-old', label: '旧模型' }, models: [{ agentId: 'agent-1', label: 'A', provider: '' }], modelsError: '', pinnedAvailable: false };
  const t = setup({ hostCall: method => (method === 'getSettings' ? { status: 200, body: gone } : { status: 400, body: { error: '设置无效' } }) });
  const root = t.mount(t.h(t.component('plugins.bundle.config'), {}));
  await settle();
  const select = root.find(node => node.type === 'select');
  assert.equal(select.props.value, 'agent-old');
  assert.ok(select.children.map(textOf).includes('旧模型（当前不可用）'));
  assert.match(textOf(root.tree()), /已钉住的模型当前不可用/);
  select.props.onChange({ target: { value: 'agent-1' } });
  root.find(node => node.type === 'Button' && textOf(node) === '保存').props.onClick();
  await settle();
  assert.match(textOf(root.find(byProp('role', 'alert')) || ''), /./);
  assert.match(textOf(root.tree()), /设置无效/);

  const broken = setup({ hostCall: () => { throw new Error('boom'); } });
  const failedRoot = broken.mount(broken.h(broken.component('plugins.bundle.config'), {}));
  await settle();
  assert.match(textOf(failedRoot.tree()), /读取设置失败：boom/);
});

// ── 5. Theme ────────────────────────────────────────────────────────────────────────────────────────────────────────
function fakeThemePage() {
  const vars = { '--background': 'rgb(255, 255, 255)', '--foreground': 'rgb(10, 10, 10)', '--muted-foreground': 'rgb(100, 100, 100)', '--primary': 'rgb(0, 120, 255)', '--primary-foreground': 'rgb(255, 255, 255)' };
  const state = { dark: false, observers: [] };
  const root = { classList: { contains: name => name === 'dark' && state.dark } };
  const saved = { document: globalThis.document, getComputedStyle: globalThis.getComputedStyle, MutationObserver: globalThis.MutationObserver };
  globalThis.document = { documentElement: root, createElement: () => ({ getContext: () => null }) };
  globalThis.getComputedStyle = () => ({ getPropertyValue: name => vars[name] || '' });
  globalThis.MutationObserver = class { constructor(callback) { this.callback = callback; this.live = true; state.observers.push(this); } observe(target, options) { this.target = target; this.options = options; } disconnect() { this.live = false; } };
  return {
    vars, state,
    change(next) { Object.assign(vars, next.vars || {}); if ('dark' in next) state.dark = next.dark; state.observers.filter(o => o.live).forEach(o => o.callback([])); },
    restore() { Object.assign(globalThis, saved); for (const [key, value] of Object.entries(saved)) if (value === undefined) delete globalThis[key]; },
  };
}

test('theme: the host page\'s mode and accent are read from its CSS variables, and subscribers hear about real changes only', () => {
  const page = fakeThemePage();
  try {
    const t = setup();
    const theme = t.exports._internals.readHostTheme();
    assert.deepEqual([theme.mode, theme.primary, theme.bg, theme.fg, theme.mutedFg], ['light', 'rgb(0, 120, 255)', 'rgb(255, 255, 255)', 'rgb(10, 10, 10)', 'rgb(100, 100, 100)']);
    const store = t.exports._internals.createThemeStore(t.exports._internals.readHostTheme);
    const heard = [];
    const off = store.subscribe(() => heard.push(store.get().mode + '|' + store.get().primary));
    const observer = page.state.observers.at(-1);
    assert.deepEqual([...observer.options.attributeFilter].sort(), ['class', 'data-theme', 'style'], 'class (dark), style (accent variables) and data-theme are watched');
    page.change({});
    assert.equal(heard.length, 0, 'an attribute change that changes nothing shown is not news');
    page.change({ dark: true });
    page.change({ vars: { '--primary': 'rgb(200, 30, 90)' } });
    assert.deepEqual(heard, ['dark|rgb(0, 120, 255)', 'dark|rgb(200, 30, 90)']);
    off();
    assert.equal(observer.live, false, 'no subscribers, no observer');
  } finally { page.restore(); }
});

test('theme: ring colours follow the accent and the muted text colour, and re-draw when the host theme changes', async () => {
  const page = fakeThemePage();
  try {
    const t = setup();
    t.emit('summary', { items: { s1: item('completed', 100), s2: item('unstarted', 0, { sessionId: 's2' }), s3: item('unfinished', 40, { sessionId: 's3' }) } });
    const Mark = t.component('sidebar.session.row.leading');
    const root = t.mount(t.h(t.React.Fragment, null, t.h(Mark, { sessionId: 's1' }), t.h(Mark, { sessionId: 's2' }), t.h(Mark, { sessionId: 's3' })));
    assert.equal(ringColorOf(root, 's1'), 'rgb(0, 120, 255)', 'completed is the host accent');
    assert.equal(ringColorOf(root, 's2'), 'rgb(100, 100, 100)', 'unstarted is the host\'s muted colour');
    assert.equal(ringColorOf(root, 's3'), t.exports._internals.STATE_COLORS.unfinished, 'unfinished keeps its warning colour');
    assert.equal(root.find(byProp('data-progress-mark', 's1')).props['data-theme-mode'], 'light');

    page.change({ dark: true, vars: { '--primary': 'rgb(255, 160, 0)', '--muted-foreground': 'rgb(170, 170, 170)' } });
    assert.equal(ringColorOf(root, 's1'), 'rgb(255, 160, 0)', 'a new accent reaches rings that are already on screen');
    assert.equal(ringColorOf(root, 's2'), 'rgb(170, 170, 170)');
    assert.equal(root.find(byProp('data-progress-mark', 's1')).props['data-theme-mode'], 'dark');
    t.emit('summary', { items: { s1: item('pushed', 100) } });
    assert.equal(ringColorOf(root, 's1'), '#a17be3', 'a completed and pushed record draws purple');
  } finally { page.restore(); }
});

test('theme: the compact card page gets the current theme when it starts and every change after, and applies it as variables inside the page', async () => {
  const page = fakeThemePage();
  try {
    const t = setup();
    const View = t.component('conversation.chat.commandview');
    t.mount(t.h(View, { sessionId: 's1', node: { id: 'n', status: 'done' } }));
    const card = t.pages[0];
    card.onMessage({ kind: 'ready' });
    assert.deepEqual([card.posted.at(-1).theme.mode, card.posted.at(-1).theme.primary], ['light', 'rgb(0, 120, 255)']);
    page.change({ dark: true, vars: { '--primary': 'rgb(255, 160, 0)', '--background': 'rgb(20, 20, 20)' } });
    const pushed = card.posted.at(-1);
    assert.equal(pushed.kind, 'theme');
    assert.deepEqual([pushed.theme.mode, pushed.theme.primary, pushed.theme.bg], ['dark', 'rgb(255, 160, 0)', 'rgb(20, 20, 20)']);
    assert.match(card.html, /data-color-mode="light"/, 'the page starts in the mode the host was in');

    // and the sidebar card keeps following as before
    const sidebar = t.mount(t.h(t.component('sidebar.right.pane.tab'), {}));
    const side = t.pages.find(item => item !== card);
    side.onMessage({ kind: 'ready' });
    page.change({ dark: false, vars: { '--primary': 'rgb(1, 2, 3)' } });
    assert.equal(side.posted.at(-1).theme.primary, 'rgb(1, 2, 3)');
    sidebar.unmount();
  } finally { page.restore(); }
});

// ── 6. Inside the embedded page ─────────────────────────────────────────────────────────────────────────────────────
function runCompactBridge(t) {
  const target = new EventTarget();
  const posted = [];
  const style = new Map();
  const attrs = new Map();
  const created = [];
  const container = { id: 'at-card', textContent: '', children: [], appendChild(node) { this.children.push(node); }, getBoundingClientRect: () => ({ height: container.height }), height: 0 };
  const intervals = [];
  const window = Object.assign(target, {
    oktamindHost: { post: message => posted.push(JSON.parse(JSON.stringify(message))) },
    installCodexSessionStatus: (version, restored, options) => {
      const api = { options, replies: [], events: [], themes: [], destroyed: false,
        reply: message => api.replies.push(message), receiveCardEvent: value => api.events.push(value), setTheme: mode => api.themes.push(mode), destroy: () => { api.destroyed = true; } };
      created.push(api);
      return api;
    },
  });
  window.dispatchEvent = EventTarget.prototype.dispatchEvent.bind(target);
  window.addEventListener = EventTarget.prototype.addEventListener.bind(target);
  const document = {
    readyState: 'complete', addEventListener() {},
    getElementById: id => (id === 'at-card' ? container : null),
    createElement: () => ({ style: {}, textContent: '' }),
    documentElement: { style: { setProperty: (name, value) => style.set(name, value) }, setAttribute: (name, value) => attrs.set(name, value) },
  };
  const sandbox = { window, document, Promise, JSON, Error, setTimeout, clearTimeout, setInterval: fn => intervals.push(fn), Event };
  vm.runInNewContext(`(${t.exports._internals.compactBridge.toString()})()`, sandbox);
  return { window, posted, style, attrs, created, container, intervals, send: detail => window.dispatchEvent(Object.assign(new Event('oktamind-host-message'), { detail })) };
}
const theme = { mode: 'dark', bg: 'rgb(20, 20, 20)', fg: 'rgb(230, 230, 230)', mutedFg: 'rgb(150, 150, 150)', primary: 'rgb(255, 160, 0)', onPrimary: 'rgb(0, 0, 0)' };

test('page: says ready, loads the card for the session, mounts the shared renderer as an independent card with the host theme, and reports its height', async () => {
  const t = setup();
  const page = runCompactBridge(t);
  assert.deepEqual(page.posted[0], { kind: 'ready' });
  page.send({ kind: 'init', sessionId: 's1', title: '会话一', theme });
  assert.equal(page.attrs.get('data-color-mode'), 'dark');
  assert.equal(page.style.get('--primary'), 'rgb(255, 160, 0)');
  assert.equal(page.window.__agentThingsHostAccent, 'rgb(255, 160, 0)', 'the shared card reads its accent from here');
  assert.equal(page.style.get('--agent-things-accent'), 'rgb(255, 160, 0)');
  const call = page.posted.find(message => message.kind === 'call');
  assert.deepEqual([call.op, call.args], ['card', { sessionId: 's1' }]);
  page.container.height = 301.2;
  page.send({ kind: 'result', id: call.id, response: { status: 200, body: { key: '["local","local:s1"]', session: { capabilities: { analyze: true } }, analysisState: { timeline: [] }, snapshot: { revision: 4, records: {} } } } });
  await settle();
  assert.equal(page.created.length, 1);
  const options = page.created[0].options;
  assert.equal(options.key, '["local","local:s1"]');
  assert.equal(options.independent, true);
  assert.equal(options.streamConnected, true, 'pushes, not polling');
  assert.deepEqual([options.theme, options.lang, options.title], ['dark', 'zh', '会话一']);
  assert.equal(options.container, page.container);
  assert.equal(options.snapshot.revision, 4);

  assert.equal(page.posted.filter(message => message.kind === 'size').length, 1, 'the height is reported right after mounting');
  assert.equal(page.posted.find(message => message.kind === 'size').height, 302);
  page.container.height = 250;
  page.intervals.forEach(fn => fn());
  assert.equal(page.posted.filter(message => message.kind === 'size').at(-1).height, 250, 'and again when it changes');
});

test('page: the corner buttons are passed to the shared card only when the host offers them; × posts close, 在侧栏打开 asks the host and fails with its reason', async () => {
  const t = setup();
  const mountWith = async (init) => {
    const page = runCompactBridge(t);
    page.send({ kind: 'init', sessionId: 's1', title: '会话一', theme, ...init });
    const call = page.posted.find(message => message.kind === 'call');
    page.send({ kind: 'result', id: call.id, response: { status: 200, body: { key: 'k', session: {}, snapshot: { revision: 1, records: {} } } } });
    await settle();
    return page;
  };
  const bare = await mountWith({});
  assert.equal(bare.created[0].options.onClose, undefined, 'no ×');
  assert.equal(bare.created[0].options.openPane, undefined, 'no 在侧栏打开');

  const popover = await mountWith({ closable: true, openPane: true });
  const options = popover.created[0].options;
  options.onClose();
  assert.deepEqual(popover.posted.at(-1), { kind: 'close' });
  const opening = options.openPane({ key: 'k' });
  const ask = popover.posted.at(-1);
  assert.deepEqual([ask.kind, ask.op], ['call', 'openPane']);
  popover.send({ kind: 'result', id: ask.id, response: { status: 200, body: { ok: true } } });
  await opening;
  const refused = options.openPane({ key: 'k' });
  popover.send({ kind: 'result', id: popover.posted.at(-1).id, response: { status: 409, body: { error: '当前设备没有右侧栏' } } });
  await assert.rejects(refused, /当前设备没有右侧栏/, 'the shared card shows the reason under its buttons');
});

test('page: inside the popover the shared card gets the original scrolling back (max height on the shell, scrolling body); in the conversation it does not', async () => {
  const t = setup();
  const mountWith = async (init) => {
    const page = runCompactBridge(t);
    const styles = [];
    const shadow = { getElementById: id => styles.find(item => item.id === id) || null, appendChild: node => { styles.push(Object.assign(node, { remove() { styles.splice(styles.indexOf(node), 1); } })); } };
    page.container.querySelector = selector => (selector === '[data-codex-session-status-panel]' ? { shadowRoot: shadow } : null);
    page.send({ kind: 'init', sessionId: 's1', title: '会话一', theme, ...init });
    const call = page.posted.find(message => message.kind === 'call');
    page.send({ kind: 'result', id: call.id, response: { status: 200, body: { key: 'k', session: {}, snapshot: { revision: 1, records: {} } } } });
    await settle();
    return styles;
  };
  const popover = await mountWith({ maxHeight: 612.7 });
  assert.equal(popover.length, 1);
  assert.equal(popover[0].textContent, '.shell{max-height:612px}.panel-body{overflow:auto}');
  assert.deepEqual(await mountWith({}), [], 'the conversation card keeps the embedded full height');
});

test('page: the card\'s messages become host calls and the replies go back into the card; bookkeeping messages need no round trip', async () => {
  const t = setup();
  const page = runCompactBridge(t);
  page.send({ kind: 'init', sessionId: 's1', title: '', theme });
  const load = page.posted.find(message => message.kind === 'call');
  page.send({ kind: 'result', id: load.id, response: { status: 200, body: { key: 'k', session: {}, analysisState: {}, snapshot: { revision: 1 } } } });
  await settle();
  const api = page.created[0];

  api.options.send(JSON.stringify({ type: 'analyze', requestId: 'r1', key: 'k' }));
  await settle();
  const rpc = page.posted.filter(message => message.kind === 'call' && message.op === 'rpc').at(-1);
  assert.deepEqual(rpc.args.message, { type: 'analyze', requestId: 'r1', key: 'k' });
  page.send({ kind: 'result', id: rpc.id, response: { status: 200, body: { requestId: 'r1', session: { analysis: { status: 'pending' } } } } });
  await settle();
  assert.deepEqual(api.replies.at(-1), { requestId: 'r1', session: { analysis: { status: 'pending' } } });

  const callsBefore = page.posted.filter(message => message.kind === 'call').length;
  api.options.send(JSON.stringify({ type: 'panel-event', requestId: 'p1', action: 'open' }));
  api.options.send(JSON.stringify({ type: 'cancel-request', requestId: 'p2' }));
  api.options.send('not json');
  await settle();
  assert.equal(page.posted.filter(message => message.kind === 'call').length, callsBefore, 'no host call for bookkeeping');
  assert.deepEqual(api.replies.slice(-2).map(reply => reply.requestId), ['p1', 'p2']);

  api.options.send(JSON.stringify({ type: 'clear', requestId: 'r2', key: 'k', expectedRevision: 2 }));
  await settle();
  const failing = page.posted.filter(message => message.kind === 'call' && message.op === 'rpc').at(-1);
  page.send({ kind: 'result', id: failing.id, response: { status: 200, body: { requestId: 'r2', error: '此会话已在其他窗口更新', errorInfo: { code: 'REVISION_CONFLICT' } } } });
  await settle();
  assert.equal(api.replies.at(-1).errorInfo.code, 'REVISION_CONFLICT', 'a conflict reaches the card as the card expects it');
});

test('page: pushes refresh the card, a theme message restyles it, a new session replaces it, and failures are shown instead of an empty frame', async () => {
  const t = setup();
  const page = runCompactBridge(t);
  page.send({ kind: 'init', sessionId: 's1', title: '', theme });
  page.send({ kind: 'result', id: page.posted.find(message => message.kind === 'call').id, response: { status: 200, body: { key: 'k', session: {}, analysisState: {}, snapshot: { revision: 1 } } } });
  await settle();
  const api = page.created[0];
  page.send({ kind: 'card', payload: { key: 'k', session: { s: 2 }, analysisState: { a: 2 }, snapshot: { revision: 2 } } });
  assert.deepEqual(JSON.parse(JSON.stringify(api.events.at(-1))), { snapshot: { revision: 2 }, analysisState: { a: 2 }, session: { s: 2 } });

  page.send({ kind: 'theme', theme: { ...theme, mode: 'light', primary: 'rgb(0, 100, 200)' } });
  assert.equal(page.style.get('--primary'), 'rgb(0, 100, 200)');
  assert.equal(page.window.__agentThingsHostAccent, 'rgb(0, 100, 200)');
  assert.deepEqual(api.themes, ['light'], 'the shared card is told the mode so it re-derives its palette');

  page.send({ kind: 'session', sessionId: 's2', title: '' });
  const second = page.posted.filter(message => message.kind === 'call' && message.op === 'card').at(-1);
  assert.equal(second.args.sessionId, 's2');
  page.send({ kind: 'result', id: second.id, response: { status: 200, body: { key: 'k2', session: {}, analysisState: {}, snapshot: { revision: 1 } } } });
  await settle();
  assert.equal(api.destroyed, true, 'the previous session\'s card is torn down');
  assert.equal(page.created.length, 2);

  page.send({ kind: 'session', sessionId: 's3', title: '' });
  const third = page.posted.filter(message => message.kind === 'call' && message.op === 'card').at(-1);
  page.send({ kind: 'result', id: third.id, response: { status: 500, body: { error: '账本损坏' } } });
  await settle();
  assert.equal(page.container.children.at(-1).textContent, '账本损坏');
  page.send({ kind: 'session', sessionId: '', title: '' });
  assert.equal(page.container.children.at(-1).textContent, '请先打开一个会话');
});

test('page: the composed document defines the shared presentation and the shared renderer before the bridge runs, and nothing can close its own script tag', () => {
  const t = setup();
  const html = t.pages.length ? '' : t.exports._internals.composeCompactHtml({ foundation: 'module.exports = { createPresentation: function (lang) { return { lang: lang, evil: "</script>" }; } };', card: 'function installCodexSessionStatus() { return "</SCRIPT><b>"; }' }, { mode: 'light' });
  assert.match(html, /<html lang="zh-CN" data-color-mode="light" style="color-scheme:light">/);
  const scripts = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map(match => match[1]);
  assert.equal(scripts.length, 3, 'foundation, card, bridge: no extra script tag was opened by embedded text');
  const sandbox = { window: {}, document: { readyState: 'complete', addEventListener() {} } };
  sandbox.window.window = sandbox.window;
  vm.runInNewContext(scripts[0], sandbox);
  assert.equal(sandbox.window.__agentThingsPresentation.lang, 'zh');
  vm.runInNewContext(scripts[1], sandbox);
  assert.equal(typeof sandbox.installCodexSessionStatus, 'function');
  assert.ok(scripts[2].includes('oktamindHost'));
  assert.ok(html.indexOf('<div id="at-card"></div>') < html.indexOf(scripts[2]), 'the card container exists before the bridge looks for it');
});
