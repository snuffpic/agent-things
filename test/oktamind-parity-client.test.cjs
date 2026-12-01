'use strict';
// The page half of the OKtaMind parity features, run from the built dist/client.js against stand-ins for React, @oktamind/plugin-ui
// (Popover, EmbeddedPage …) and ctx (slots, host, workbench). test/oktamind-react-harness.cjs gives the stand-in React real hook semantics,
// so clicks, state, effects and re-renders after a push or a theme change are the plugin's own code running.
// Compact cards (Popover and /things) mount directly into Shadow DOM via the inlined shared renderer; only the workbench tab uses EmbeddedPage.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const { buildPlugin } = require('./oktamind-support.cjs');
const { createHarness, findAll, fakeEvent, settle } = require('./oktamind-react-harness.cjs');

const plugin = buildPlugin();
test.after(() => plugin.cleanup());
const clientCode = fs.readFileSync(path.join(plugin.pluginDir, 'dist/client.js'), 'utf8');

function loadClient(requireImpl, hostWindow) {
  let loaded = null;
  const loader = { load: module => { loaded = module; } };
  const targetWindow = hostWindow || {};
  targetWindow.__ModuleLoader__ = loader;
  new Function('window', clientCode)(targetWindow);
  return loaded.factory(requireImpl);
}

/** Everything the plugin needs from the host, with real hook semantics and recording UI/card stand-ins. */
function setup({ withPopover = true, withWorkbench = true, useRealCard = false, hostWindow = null, hostCall } = {}) {
  const { React, mount } = createHarness();
  const h = React.createElement;
  const pages = []; // every EmbeddedPage drawn (only the workbench tab now)
  const cards = []; // every installCodexSessionStatus invocation (Popover and /things compact card)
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
  const exports = loadClient(requireImpl, hostWindow);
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
  if (!useRealCard) {
    ctx._installCard = (version, restored, options) => {
      const api = {
        version,
        restored,
        options,
        replies: [],
        events: [],
        themes: [],
        destroyed: false,
        reply: message => api.replies.push(message),
        receiveCardEvent: value => api.events.push(value),
        setTheme: mode => api.themes.push(mode),
        destroy: () => { api.destroyed = true; },
      };
      cards.push(api);
      return api;
    };
  }
  if (withWorkbench) ctx.workbench = { open: (key, options) => { opened.push({ key, options }); return setup.openResult; } };
  setup.openResult = true;
  const teardown = exports.apply(ctx);
  const component = slot => registered.find(entry => entry.slot === slot).component;
  const descriptor = slot => registered.find(entry => entry.slot === slot).descriptor;
  return {
    React, h, mount, pages, cards, ui, ctx, exports, registered, hostCalls, opened, teardown, component, descriptor,
    emit: (type, payload) => (handlers.get(type) || []).forEach(handler => handler(payload, { sessionId: null })),
  };
}
const byProp = (name, value) => node => node.props && (value === undefined ? name in node.props : node.props[name] === value);
const textOf = node => (typeof node === 'string' ? node : Array.isArray(node) ? node.map(textOf).join('') : node && node.children ? textOf(node.children) : '');
const item = (state, progress, extra = {}) => ({ sessionId: 's1', state, progress, totalTasks: 4, completedTasks: 1, ...extra });
const ringColorOf = (root, id) => findAll(root.find(byProp('data-progress-anchor', id)), node => node.type === 'circle').at(-1).props.stroke;

// ── 1. The ring & direct Shadow DOM Popover ───────────────────────────────────────────────────────────────────────────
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

test('an unrecorded session shows an empty ring when selected or hovered and keeps the direct Shadow DOM card open after pointer exit', async () => {
  const cardBody = { key: '["local","local:s2"]', session: { capabilities: { analyze: true } }, analysisState: { revision: 0, timeline: [] }, snapshot: { revision: 1, records: {} } };
  const t = setup({ hostCall: method => (method === 'getCard' ? { status: 200, body: cardBody } : { status: 200, body: { items: {} } }) });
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
  assert.equal(t.pages.length, 0, 'the Popover mounts directly in Shadow DOM without creating an EmbeddedPage');
  assert.equal(t.cards.length, 1);
  assert.equal(t.cards[0].options.title, '会话二');
  await settle();
  assert.equal(t.cards[0].events.at(-1).snapshot.revision, 1, 'hydrated asynchronously after instant first paint');

  t.cards[0].options.onClose();
  assert.equal(root.find(byProp('data-progress-panel')), null);
  assert.equal(t.cards[0].destroyed, true, 'closing the Popover destroys the card instance');
  assert.equal(ring(), null);

  t.emit('summary', { items: { s2: item('unfinished', 25, { sessionId: 's2' }) } });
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

test('clicking the ring mounts the shared card directly in Shadow DOM with zero EmbeddedPage, prefetches on hover, and handles corner buttons cleanly', async () => {
  const prefetchedBody = {
    key: '["local","local:s1"]',
    session: { capabilities: { analyze: true } },
    analysisState: { revision: 4, timeline: [] },
    snapshot: { revision: 9, records: { '["local","local:s1"]': { state: 'unfinished', progress: 25, note: 'cached note', revision: 9 } } },
  };
  const t = setup({ hostCall: method => (method === 'getCard' ? { status: 200, body: prefetchedBody } : { status: 200, body: { items: {} } }) });
  await settle();
  t.emit('summary', { items: { s1: item('unfinished', 25) } });
  const root = t.mount(t.h(t.component('sidebar.session.row.leading'), { sessionId: 's1', title: 'OROS项目代码与功能解析' }));
  assert.equal(root.find(byProp('data-progress-panel')), null, 'closed: no panel');
  assert.equal(t.pages.length, 0);
  assert.equal(t.cards.length, 0);

  // Hover prefetches getCard so the very first frame of opening already carries full tasks/notes.
  root.find(byProp('data-progress-mark', 's1')).props.onMouseEnter();
  await settle();
  assert.equal(t.hostCalls.filter(c => c.method === 'getCard').length, 1);

  root.find(node => node.type === 'Popover').props.onOpenChange(true);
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
  const cardWrapper = root.find(byProp('data-progress-card', 's1'));
  assert.equal(cardWrapper.props.style.width, 340, 'the frame is exactly the card width (no strip beside it)');
  assert.equal('height' in cardWrapper.props.style, false, 'no hardcoded 240px height jump: container sizes naturally to the Shadow DOM card');
  assert.equal(findAll(root.tree(), node => node.type === 'Button').length, 0, 'no footer button');
  assert.equal(t.pages.length, 0, 'no EmbeddedPage iframe is created for the Popover');
  assert.equal(t.cards.length, 1);

  const opts = t.cards[0].options;
  assert.deepEqual([opts.title, opts.independent, opts.streamConnected], ['OROS项目代码与功能解析', true, true]);
  assert.equal(opts.snapshot.revision, 9, 'first synchronous render already uses the prefetched snapshot');
  assert.ok(opts.maxHeight >= 120, 'the popover passes its height limit (the window minus a margin, like the original panel)');
  assert.equal(typeof opts.onClose, 'function');
  assert.equal(typeof opts.openPane, 'function');

  await opts.openPane({ key: opts.key });
  assert.deepEqual(t.opened, [{ key: 'progress', options: { sessionId: 's1' } }], 'contract H3: ctx.workbench.open(key, { sessionId })');
  assert.equal(t.descriptor('sidebar.right.pane.tab').key, 'progress');
  assert.equal(root.find(byProp('data-progress-panel')), null, 'the panel closes after opening in the sidebar');

  root.find(node => node.type === 'Popover').props.onOpenChange(true);
  t.cards.at(-1).options.onClose();
  assert.equal(root.find(byProp('data-progress-panel')), null, 'the card\'s × closes the popover');
});

test('without hover prefetch, opening renders immediately from store summary then upgrades seamlessly; workbench failure keeps popover open; host without workbench omits openPane', async () => {
  const phone = setup({ hostCall: method => (method === 'getCard' ? { status: 200, body: { key: 'k', session: {}, analysisState: { revision: 0, timeline: [] }, snapshot: { revision: 3, records: {} } } } : { status: 200, body: { items: {} } }) });
  phone.ctx.workbench.open = (key, options) => { phone.opened.push({ key, options }); return false; };
  phone.emit('summary', { items: { s1: item('unfinished', 40) } });
  const root = phone.mount(phone.h(phone.component('sidebar.session.row.leading'), { sessionId: 's1' }));
  root.find(node => node.type === 'Popover').props.onOpenChange(true);
  const firstFrame = phone.cards[0].options;
  assert.equal(firstFrame.snapshot.revision, -1, 'instant fallback uses revision -1 so real payload always supersedes it');
  assert.equal(firstFrame.snapshot.records['["local","local:s1"]'].progress, 40, 'first frame shows known progress right away');
  await settle();
  assert.equal(phone.cards[0].events.at(-1).snapshot.revision, 3);
  await assert.rejects(phone.cards[0].options.openPane({ key: 'k' }), /当前设备没有右侧栏/);
  assert.ok(root.find(byProp('data-progress-panel')), 'still open when no workbench exists');

  const old = setup({ withWorkbench: false });
  old.emit('summary', { items: { s1: item('unfinished', 25) } });
  const oldRoot = old.mount(old.h(old.component('sidebar.session.row.leading'), { sessionId: 's1' }));
  oldRoot.find(node => node.type === 'Popover').props.onOpenChange(true);
  assert.equal(old.cards[0].options.openPane, undefined);
  assert.equal(old.cards[0].options.title, '会话进度', 'a row without a title falls back to the label');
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
test('the /things command view mounts directly in Shadow DOM without EmbeddedPage, has session title, openPane, no ×, and full height', async () => {
  const t = setup();
  const descriptor = t.descriptor('conversation.chat.commandview');
  assert.equal(descriptor.key, 'things', 'contract H4: the slot is keyed by the command name');
  const View = t.component('conversation.chat.commandview');
  const root = t.mount(t.h(View, { sessionId: 's1', node: { id: 'n1', name: 'things', rawInput: '', status: 'done', result: { kind: 'success', text: '当前进度 40%' }, createdAt: 1 } }));
  const wrapper = root.find(byProp('data-things-command', 'n1'));
  assert.ok(wrapper);
  for (const key of ['border', 'background', 'borderRadius', 'maxWidth']) assert.equal(key in wrapper.props.style, false, `no ${key} around the card`);
  assert.ok(root.find(byProp('data-progress-card', 's1')));
  assert.equal(findAll(root.tree(), node => node.type === 'Button').length, 0, 'no footer button');
  assert.equal(t.pages.length, 0, 'no EmbeddedPage iframe for /things');
  assert.equal(t.cards.length, 1);

  const opts = t.cards[0].options;
  assert.deepEqual([opts.title, opts.onClose, typeof opts.openPane, opts.maxHeight], ['会话一', undefined, 'function', 0], 'title of the open session; in the conversation no × and no height limit');
  await opts.openPane({ key: opts.key });
  assert.deepEqual(t.opened, [{ key: 'progress', options: { sessionId: 's1' } }]);
  assert.ok(root.find(byProp('data-progress-card', 's1')), 'the card stays in the conversation after opening the sidebar');

  const failed = t.mount(t.h(View, { sessionId: 's7', node: { id: 'n2', status: 'error', result: { kind: 'error', text: '请先打开一个会话再使用 /things' } } }));
  assert.match(textOf(failed.find(byProp('role', 'alert'))), /请先打开一个会话/);
  const noSession = t.mount(t.h(View, { sessionId: '', node: { id: 'n3', status: 'done' } }));
  assert.equal(noSession.find(byProp('data-progress-card')), null);
});

test('the direct card answers rpc messages, avoids host round trips for bookkeeping/updates, and refreshes only on its own session push', async () => {
  const cardPayload = { key: 'k', session: {}, analysisState: { revision: 1, timeline: [] }, snapshot: { revision: 3, records: {} } };
  const rpcReply = { requestId: 'q1', ok: true, key: 'k', session: {}, analysisState: { revision: 2 }, snapshot: { revision: 4, records: {} } };
  const t = setup({ hostCall: method => (method === 'getCard' ? { status: 200, body: cardPayload } : method === 'rpc' ? { status: 200, body: rpcReply } : { status: 200, body: { items: {} } }) });
  const View = t.component('conversation.chat.commandview');
  const root = t.mount(t.h(View, { sessionId: 's1', node: { id: 'n', status: 'done' } }));
  await settle();
  const card = t.cards[0];

  card.options.send(JSON.stringify({ type: 'analyze', requestId: 'q1', key: 'k' }));
  await settle();
  assert.deepEqual(t.hostCalls.filter(call => call.method === 'rpc').map(call => call.args), [{ message: { type: 'analyze', requestId: 'q1', key: 'k' } }]);
  assert.deepEqual(card.replies.at(-1), rpcReply);

  const callsBefore = t.hostCalls.length;
  card.options.send(JSON.stringify({ type: 'panel-event', requestId: 'p1', action: 'open' }));
  card.options.send(JSON.stringify({ type: 'cancel-request', requestId: 'p2' }));
  card.options.send('not json');
  await settle();
  assert.equal(t.hostCalls.length, callsBefore, 'bookkeeping messages need no host IPC');
  assert.deepEqual(card.replies.slice(-2).map(r => r.requestId), ['p1', 'p2']);

  card.options.send(JSON.stringify({ type: 'app-update-info', requestId: 'p3', force: true }));
  await settle();
  assert.deepEqual(t.hostCalls.at(-1), { method: 'rpc', args: { message: { type: 'app-update-info', requestId: 'p3', force: true } } }, 'update checks forward to host rpc');

  const eventsBefore = card.events.length;
  t.emit('session', { sessionId: 'someone-else', session: {} });
  await settle();
  assert.equal(card.events.length, eventsBefore, 'another session\'s change is not for this card');

  t.emit('session', { sessionId: 's1', session: {} });
  await settle();
  assert.equal(card.events.length, eventsBefore + 1, 'this session\'s change pushes a fresh view');
  assert.equal(card.events.at(-1).snapshot.revision, 3);

  root.unmount();
  assert.equal(card.destroyed, true);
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

test('theme: the direct compact card receives current theme/accent and updates via setTheme, while the workbench EmbeddedPage keeps receiving theme messages', async () => {
  const page = fakeThemePage();
  try {
    const t = setup();
    const View = t.component('conversation.chat.commandview');
    t.mount(t.h(View, { sessionId: 's1', node: { id: 'n', status: 'done' } }));
    const card = t.cards[0];
    assert.equal(card.options.theme, 'light');
    assert.equal(card.options.getAccent(), 'rgb(0, 120, 255)');
    page.change({ dark: true, vars: { '--primary': 'rgb(255, 160, 0)', '--background': 'rgb(20, 20, 20)' } });
    assert.equal(card.themes.at(-1), 'dark');
    assert.equal(card.options.getAccent(), 'rgb(255, 160, 0)');

    // and the sidebar workbench card keeps following via EmbeddedPage messages
    const sidebar = t.mount(t.h(t.component('sidebar.right.pane.tab'), {}));
    const side = t.pages[0];
    side.onMessage({ kind: 'ready' });
    page.change({ dark: false, vars: { '--primary': 'rgb(1, 2, 3)' } });
    assert.equal(side.posted.at(-1).theme.primary, 'rgb(1, 2, 3)');
    sidebar.unmount();
  } finally { page.restore(); }
});

// ── 6. Real inlined installCodexSessionStatus inside Shadow DOM & cardCache ────────────────────────────────────────
test('cardCache deduplicates in-flight getCard calls and invalidates cleanly', async () => {
  const t = setup();
  let resolves = [];
  const cache = t.exports._internals.createCardCache({
    host: {
      call: () => new Promise(resolve => { resolves.push(resolve); }),
    },
  });
  const p1 = cache.fetch('s1');
  const p2 = cache.fetch('s1');
  assert.equal(resolves.length, 1, 'concurrent fetches share one host call');
  const payload = { key: 'k', session: {}, analysisState: { revision: 1 }, snapshot: { revision: 1, records: {} } };
  resolves[0]({ status: 200, body: payload });
  const [r1, r2] = await Promise.all([p1, p2]);
  assert.equal(r1.ok, true);
  assert.equal(r2.payload, payload);
  assert.equal(cache.get('s1'), payload);

  const r3 = await cache.fetch('s1');
  assert.equal(resolves.length, 1, 'TTL hit skips host call');
  assert.equal(r3.payload, payload);
  cache.invalidate('s1');
  assert.equal(cache.get('s1'), null);
});

test('real inlined renderer mounts into Shadow DOM without polluting host globals and enforces popover maxHeight', async () => {
  const saved = {
    window: globalThis.window,
    document: globalThis.document,
    getComputedStyle: globalThis.getComputedStyle,
    MutationObserver: globalThis.MutationObserver,
    ResizeObserver: globalThis.ResizeObserver,
    matchMedia: globalThis.matchMedia,
    requestAnimationFrame: globalThis.requestAnimationFrame,
    cancelAnimationFrame: globalThis.cancelAnimationFrame,
    innerHeight: globalThis.innerHeight,
  };
  const makeEl = (tag) => {
    const attrs = new Map();
    const styles = new Map();
    const listeners = new Map();
    const node = {
      tagName: String(tag || 'DIV').toUpperCase(),
      nodeType: 1,
      children: [],
      style: {
        cssText: '',
        setProperty(k, v) { styles.set(k, v); },
        getPropertyValue(k) { return styles.get(k) || ''; },
      },
      classList: { add() {}, remove() {}, toggle() {}, contains: () => false },
      setAttribute(k, v) { attrs.set(k, String(v)); },
      getAttribute(k) { return attrs.has(k) ? attrs.get(k) : null; },
      removeAttribute(k) { attrs.delete(k); },
      append(...items) { this.children.push(...items); },
      appendChild(item) { this.children.push(item); return item; },
      replaceChildren(...items) { this.children = [...items]; },
      remove() {},
      focus() {},
      scrollIntoView() {},
      addEventListener(type, fn) { listeners.set(type, fn); },
      removeEventListener(type) { listeners.delete(type); },
      querySelector() { return null; },
      querySelectorAll: () => [],
      getBoundingClientRect: () => ({ width: 100, height: 20, top: 0, bottom: 20, left: 0, right: 100 }),
      attachShadow() {
        const shadow = makeEl('#shadow-root');
        shadow.activeElement = null;
        node.shadowRoot = shadow;
        return shadow;
      },
    };
    let text = '';
    Object.defineProperty(node, 'textContent', {
      get() { return text; },
      set(val) { text = String(val ?? ''); if (!text) node.children = []; },
    });
    return node;
  };
  const rootEl = makeEl('html');
  const fakeWin = { innerHeight: 700, addEventListener() {}, removeEventListener() {} };
  globalThis.window = fakeWin;
  globalThis.innerHeight = 700;
  globalThis.document = {
    documentElement: rootEl,
    body: makeEl('body'),
    head: makeEl('head'),
    createElement: tag => makeEl(tag),
    createElementNS: (_ns, tag) => makeEl(tag),
    addEventListener() {},
    removeEventListener() {},
    querySelectorAll: () => [],
  };
  globalThis.getComputedStyle = () => ({ getPropertyValue: name => (name === '--primary' ? 'rgb(0, 120, 255)' : '') });
  globalThis.MutationObserver = class { observe() {} disconnect() {} };
  globalThis.ResizeObserver = class { observe() {} disconnect() {} };
  globalThis.matchMedia = () => ({ matches: true });
  globalThis.requestAnimationFrame = () => 1;
  globalThis.cancelAnimationFrame = () => {};

  try {
    const t = setup({
      useRealCard: true,
      hostWindow: fakeWin,
      hostCall: method => (method === 'getCard'
        ? { status: 200, body: { key: '["local","local:s1"]', session: { capabilities: { analyze: true } }, analysisState: { revision: 1, timeline: [] }, snapshot: { revision: 2, records: { '["local","local:s1"]': { state: 'unfinished', progress: 55, note: '实测备注', revision: 2 } } } } }
        : { status: 200, body: { items: {} } }),
    });
    await settle();
    t.emit('summary', { items: { s1: item('unfinished', 55) } });
    const root = t.mount(t.h(t.component('sidebar.session.row.leading'), { sessionId: 's1', title: '真实卡片' }));
    root.find(node => node.type === 'Popover').props.onOpenChange(true);
    const cardDiv = root.find(byProp('data-progress-card', 's1'));
    const cardContainer = cardDiv.props.ref.current;
    assert.ok(cardContainer.children.length > 0, 'Shadow DOM host mounted synchronously on open');
    const panelHost = cardContainer.children[0];
    assert.equal(panelHost.getAttribute('data-codex-session-status-panel'), '');
    const styleTexts = panelHost.shadowRoot.children.filter(c => c.tagName === 'STYLE').map(c => c.textContent).join('\n');
    assert.match(styleTexts, /\.shell\{max-height:668px\}\.panel-body\{overflow:auto\}/, 'popover enforces maxHeight scrolling inside Shadow DOM');
    assert.equal(fakeWin.__agentThingsPresentation, undefined, 'no global presentation leak');
    assert.equal(fakeWin.__codexSessionStatus, undefined, 'no global singleton leak');
    await settle();
    root.unmount();
  } finally {
    Object.assign(globalThis, saved);
    for (const [key, value] of Object.entries(saved)) if (value === undefined) delete globalThis[key];
  }
});
