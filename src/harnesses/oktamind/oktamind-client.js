// Page half of the OKtaMind plugin. The build wraps this file in OKtaMind's client module format
// (`window.__ModuleLoader__.load({ id, factory(require) })`, see scripts/build-oktamind-plugin.cjs) and defines
//   __AGENT_THINGS_VERSION__       the plugin version
//   __AGENT_THINGS_SIDEBAR_HTML__  the shared progress sidebar (src/plugins/things/sidecars/things_board/index.html), OKtaMind-adjusted
// before it. It only uses what OKtaMind hands to plugins: `react`, `@oktamind/plugin-client`, `@oktamind/plugin-ui` and `ctx`.
//
// What it puts on screen
//   - a workbench card (slot sidebar.right.pane.tab) that embeds the shared sidebar in an EmbeddedPage;
//   - a session-row progress ring, with an empty ring on selected or hovered rows (sidebar.session.row.leading);
//     clicking it opens a Popover with the compact progress card (the shared card mounted directly in Shadow DOM) and a button that
//     opens the workbench card (ctx.workbench.open);
//   - the /things command card (slot conversation.chat.commandview, key "things"): the same compact card inside the conversation;
//   - a settings panel (slot plugins.bundle.config) to choose the model that "更新进度" asks.
// Rings, panel and cards follow the host's light/dark mode and accent colour (CSS variables on the host page, read again when they change).
// How the sidebar talks to the host half: the sidebar still calls fetch('/api/...') and opens an EventSource, as it does in every host.
// `sidebarBridge` below runs inside the embedded page and answers those with messages; this file turns the messages into
// ctx.host.call(...) and turns ctx.host.on(...) pushes back into the events the sidebar expects.
/* global __AGENT_THINGS_VERSION__, __AGENT_THINGS_SIDEBAR_HTML__, __AGENT_THINGS_FOUNDATION__, __AGENT_THINGS_INSTALL_CARD__ */

var React = require('react');
var pluginClient = require('@oktamind/plugin-client');
var pluginUi = require('@oktamind/plugin-ui');

var h = React.createElement;

// Same colors as src/ui-foundation.cjs (a test pins the equality).
var STATE_COLORS = { unstarted: '#9098a2', unfinished: '#c89b38', completed: '#548eea', pushed: '#a17be3' };
var CARD_KEY = 'progress';
var PANEL_WIDTH = 340; // the shared card's own width (presentation.layout.panelWidth): the frame is exactly the card, nothing around it
var CARD_MIN_HEIGHT = 120;

// ── Runs inside the embedded page ──────────────────────────────────────────────────────────────────────────────────
// Must not use anything from the surrounding scope: it is serialized with toString() and injected as an inline script.
function sidebarBridge() {
  var CALL_TIMEOUT_MS = 60000;
  var pending = {};
  var serial = 0;
  var sources = [];
  var host = window.oktamindHost;
  window.sidecar = { conversationId: '' };
  window.__agentThingsLang = 'zh';
  window.__agentThingsHostTheme = { mode: 'dark', primary: '' };

  function send(message) { host.post(message); }
  function call(op, args) {
    return new Promise(function (resolve, reject) {
      var id = ++serial;
      var timer = setTimeout(function () {
        if (!pending[id]) return;
        delete pending[id];
        reject(new Error('请求超时'));
      }, CALL_TIMEOUT_MS);
      pending[id] = { resolve: resolve, reject: reject, timer: timer };
      send({ kind: 'call', id: id, op: op, args: args });
    });
  }
  // The sidebar blocks on confirm(); a sandboxed page cannot show one, so the build rewrites the call to this.
  window.__oktamindConfirm = function (text) { return call('confirm', { text: String(text || '') }).then(function (reply) { return reply && reply.body && reply.body.confirmed === true; }); };

  function respond(status, body) {
    return new Response(JSON.stringify(body === undefined ? null : body), { status: status, headers: { 'Content-Type': 'application/json; charset=utf-8' } });
  }
  var nativeFetch = typeof window.fetch === 'function' ? window.fetch.bind(window) : null;
  window.fetch = function (input, init) {
    var raw = typeof input === 'string' ? input : (input && input.url) || '';
    if (raw.charAt(0) !== '/' || raw.indexOf('/api/') !== 0) {
      if (nativeFetch) return nativeFetch(input, init);
      return Promise.reject(new Error('fetch unavailable'));
    }
    var query = raw.indexOf('?') >= 0 ? raw.slice(raw.indexOf('?') + 1) : '';
    var params = new URLSearchParams(query);
    var body = {};
    try { body = init && init.body ? JSON.parse(init.body) : {}; } catch (_error) { body = {}; }
    var op = null;
    var args = {};
    if (raw.indexOf('/api/session') === 0) { op = 'session'; args = { conversationId: params.get('conversationId') || '' }; }
    else if (raw === '/api/action') { op = 'action'; args = { conversationId: body.conversationId, action: body.action, payload: body.payload || {} }; }
    else if (raw === '/api/locate') { op = 'locate'; args = { conversationId: body.conversationId, source: body.source || {} }; }
    else if (raw.indexOf('/api/ticket') === 0) { op = 'ticket'; args = { conversationId: params.get('conversationId') || '' }; }
    if (!op) return Promise.resolve(respond(404, { error: 'Not found' }));
    return call(op, args).then(function (reply) {
      var payload = reply && reply.body !== undefined ? reply.body : reply;
      var session = payload && payload.session;
      if (session && session.projectGit && session.conversationId === window.sidecar?.conversationId) showPushedChoice(session.projectGit);
      return respond((reply && reply.status) || 200, payload);
    },
      function (error) { return respond(500, { error: (error && error.message) || '请求失败' }); });
  };

  // EventSource: the host pushes `change` events for the current session; there is no network stream behind it.
  function HostEventSource(url) {
    this.url = url;
    this.readyState = 1;
    this.listeners = { snapshot: [], change: [], message: [], error: [] };
    sources.push(this);
  }
  HostEventSource.prototype.addEventListener = function (type, fn) { (this.listeners[type] || (this.listeners[type] = [])).push(fn); };
  HostEventSource.prototype.close = function () {
    this.readyState = 2;
    var at = sources.indexOf(this);
    if (at >= 0) sources.splice(at, 1);
  };
  window.EventSource = HostEventSource;
  function dispatchEvent(type, data) {
    sources.slice().forEach(function (source) {
      if (source.readyState === 2) return;
      (source.listeners[type] || []).forEach(function (fn) { try { fn({ type: type, data: JSON.stringify(data) }); } catch (_error) { /* a failing listener must not stop the others */ } });
    });
  }

  function applyTokens(theme) {
    if (!theme) return;
    var root = document.documentElement;
    if (theme.bg) root.style.setProperty('--background', theme.bg);
    if (theme.fg) root.style.setProperty('--foreground', theme.fg);
    if (theme.mutedFg) root.style.setProperty('--muted-foreground', theme.mutedFg);
    if (theme.primary) {
      root.style.setProperty('--primary', theme.primary);
      root.style.setProperty('--accent', theme.primary);
    }
    if (theme.onPrimary) {
      root.style.setProperty('--primary-foreground', theme.onPrimary);
      root.style.setProperty('--on-accent', theme.onPrimary);
    }
    if (theme.mode) {
      window.__agentThingsHostTheme = { mode: theme.mode, primary: theme.primary || '' };
      root.setAttribute('data-color-mode', theme.mode);
      root.style.setProperty('color-scheme', theme.mode);
    }
    if (typeof window.syncThemeWithHost === 'function') { try { window.syncThemeWithHost(); } catch (_error) { /* theme sync is cosmetic */ } }
    if (theme.bg) root.style.setProperty('--at-panel-bg', theme.bg);
  }

  function showPushedChoice(projectGit) {
    var choice = document.getElementById('choice-pushed');
    if (choice) choice.hidden = projectGit?.hasRemote !== true;
  }

  function switchConversation(id, title) {
    if ((id || '') !== window.sidecar?.conversationId) showPushedChoice(null);
    window.sidecar = { conversationId: id || '' };
    var data = { type: 'conversation-change', conversationId: id || '', title: title || '', allowEmpty: !id };
    window.dispatchEvent(new MessageEvent('message', { data: data, source: window.parent }));
  }

  window.addEventListener('oktamind-host-message', function (event) {
    var message = event.detail;
    if (!message || typeof message !== 'object') return;
    if (message.kind === 'result') {
      var entry = pending[message.id];
      if (!entry) return;
      delete pending[message.id];
      clearTimeout(entry.timer);
      entry.resolve(message.response);
    } else if (message.kind === 'init') {
      applyTokens(message.theme);
      switchConversation(message.conversationId, message.title);
    } else if (message.kind === 'theme') {
      applyTokens(message.theme);
    } else if (message.kind === 'conversation') {
      switchConversation(message.conversationId, message.title);
    } else if (message.kind === 'event') {
      dispatchEvent(message.event || 'change', message.data);
    }
  });
  // Say "ready" once the sidebar's own scripts have run, so the init message finds its listeners in place.
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', function () { send({ kind: 'ready' }); }, { once: true });
  else send({ kind: 'ready' });
}

// ── Page composition ───────────────────────────────────────────────────────────────────────────────────────────────
function composeSidebarHtml(rawHtml, theme) {
  var mode = theme && theme.mode === 'light' ? 'light' : 'dark';
  var html = String(rawHtml || '');
  html = html.replace('<html lang="zh-CN">', '<html lang="zh-CN" data-color-mode="' + mode + '" style="color-scheme:' + mode + '">');
  var bridge = '<script>(' + sidebarBridge.toString() + ')();<\/script>';
  var preload = '<script src="/preload.js"></script>';
  if (html.indexOf(preload) >= 0) return html.replace(preload, function () { return bridge; });
  return html.replace('</head>', function () { return bridge + '\n</head>'; });
}

var colorProbe = null;
function toRgb(value) {
  var text = String(value || '').trim();
  if (!text) return '';
  // The page uses oklch() and friends; the sidebar only understands #hex and rgb(). A canvas turns any CSS color into sRGB bytes.
  try {
    if (!colorProbe) colorProbe = document.createElement('canvas').getContext('2d', { willReadFrequently: true });
    if (!colorProbe || typeof colorProbe.getImageData !== 'function') return text;
    colorProbe.clearRect(0, 0, 1, 1);
    colorProbe.fillStyle = '#000';
    colorProbe.fillStyle = text;
    colorProbe.fillRect(0, 0, 1, 1);
    var px = colorProbe.getImageData(0, 0, 1, 1).data;
    return 'rgb(' + px[0] + ', ' + px[1] + ', ' + px[2] + ')';
  } catch (_error) { return text; }
}

function readHostTheme() {
  if (typeof document === 'undefined' || !document.documentElement) return { mode: 'dark', bg: '', fg: '', mutedFg: '', primary: '', onPrimary: '' };
  var root = document.documentElement;
  var read = function (name) {
    try { return toRgb(getComputedStyle(root).getPropertyValue(name)); } catch (_error) { return ''; }
  };
  var dark = Boolean(root.classList && root.classList.contains('dark'));
  return { mode: dark ? 'dark' : 'light', bg: read('--background'), fg: read('--foreground'), mutedFg: read('--muted-foreground'), primary: read('--primary'), onPrimary: read('--primary-foreground') };
}

function themeSignature(theme) { return [theme.mode, theme.bg, theme.fg, theme.mutedFg, theme.primary, theme.onPrimary].join('|'); }

// One watcher for every ring, card and panel: the host page's class (light / dark) and style (accent variables) are read again
// whenever they change, and subscribers hear about it only when something they show would differ.
function createThemeStore(read) {
  var current = read();
  var listeners = new Set();
  var observer = null;
  function refresh() {
    var next = read();
    if (themeSignature(next) === themeSignature(current)) return false;
    current = next;
    listeners.forEach(function (listener) { listener(); });
    return true;
  }
  function attach() {
    if (observer || typeof MutationObserver !== 'function' || typeof document === 'undefined' || !document.documentElement) return;
    observer = new MutationObserver(refresh);
    observer.observe(document.documentElement, { attributes: true, attributeFilter: ['class', 'style', 'data-theme'] });
  }
  return {
    get: function () { return current; },
    refresh: refresh,
    subscribe: function (listener) {
      listeners.add(listener);
      attach();
      refresh(); // something may have changed between the first read and the first subscriber
      return function () {
        listeners.delete(listener);
        if (!listeners.size && observer) { observer.disconnect(); observer = null; }
      };
    },
  };
}

function useHostTheme(themeStore) {
  return React.useSyncExternalStore(themeStore.subscribe, themeStore.get, themeStore.get);
}

// ── Shared progress state for the row marks ────────────────────────────────────────────────────────────────────────
function createProgressStore() {
  var items = new Map();
  var listeners = new Set();
  var notify = function () { listeners.forEach(function (listener) { listener(); }); };
  return {
    subscribe: function (listener) { listeners.add(listener); return function () { listeners.delete(listener); }; },
    get: function (sessionId) { return items.get(sessionId) || null; },
    size: function () { return items.size; },
    replace: function (next) {
      items = new Map(Object.keys(next || {}).filter(function (id) { return next[id]; }).map(function (id) { return [id, next[id]]; }));
      notify();
    },
    merge: function (patch) {
      var changed = false;
      Object.keys(patch || {}).forEach(function (id) {
        var item = patch[id];
        if (item) { items.set(id, item); changed = true; } else if (items.delete(id)) changed = true;
      });
      if (changed) notify();
    },
    clear: function () { items.clear(); listeners.clear(); },
  };
}

// Same state colours as every other host, except where the host's own palette says more: "completed" is the accent colour and
// "unstarted" the muted text colour, so the ring sits in the theme (light or dark, any accent) instead of next to it.
function ringColor(item, theme) {
  if (item.state === 'completed' && theme && theme.primary) return theme.primary;
  if (item.state === 'unstarted' && theme && theme.mutedFg) return theme.mutedFg;
  return STATE_COLORS[item.state] || STATE_COLORS.unfinished;
}

function ringLabel(item) {
  var percent = typeof item.progress === 'number' ? item.progress + '%' : '已记录';
  var tasks = item.totalTasks > 0 ? '，已完成 ' + item.completedTasks + ' / ' + item.totalTasks + ' 项' : '';
  return '进度 ' + percent + tasks;
}

function ProgressRing(props) {
  var item = props.item;
  var size = props.size || 14;
  var circumference = 62.832;
  var progress = typeof item.progress === 'number' ? Math.max(0, Math.min(100, item.progress)) : null;
  var color = ringColor(item, props.theme);
  return h('svg', { viewBox: '0 0 24 24', width: size, height: size, 'aria-hidden': 'true', focusable: 'false', style: { display: 'block', flex: 'none' } },
    h('circle', { cx: 12, cy: 12, r: 10, fill: 'none', stroke: color, strokeWidth: 2.4, opacity: progress === null ? 0.85 : 0.25 }),
    progress !== null && progress > 0
      ? h('circle', { cx: 12, cy: 12, r: 10, fill: 'none', stroke: color, strokeWidth: 2.4, strokeLinecap: 'round', strokeDasharray: (circumference * progress / 100) + ' ' + circumference, transform: 'rotate(-90 12 12)' })
      : null);
}

function useProgressItem(store, sessionId) {
  return React.useSyncExternalStore(store.subscribe, function () { return store.get(sessionId); }, function () { return null; });
}

// A click on the ring (or inside its panel) must not reach the session row: the row switches to the session on click and
// renames on double click. React events from the portal'd panel bubble through the React tree, so both sides stop them.
function stopBubble(event) { if (event && typeof event.stopPropagation === 'function') event.stopPropagation(); }
var STOP_HANDLERS = { onClick: stopBubble, onMouseDown: stopBubble, onPointerDown: stopBubble, onDoubleClick: stopBubble, onKeyDown: stopBubble };

// The original ring button (session-status.js): a 28px hit area that gets a faint rounded backdrop on hover (the text colour at 8%),
// presses down to .94 and shows the accent ring for keyboard focus. Inline styles here, so the states are React state. The ring keeps
// its 18px cell: the button overflows it by the same amount on every side instead of pushing the title.
var RING_HIT = 26;
function ringButtonStyle(state, open) {
  var active = state.hover || open;
  return {
    display: 'inline-grid', placeItems: 'center', boxSizing: 'border-box', width: RING_HIT, height: RING_HIT, margin: (18 - RING_HIT) / 2,
    padding: 0, border: 0, borderRadius: 7, cursor: 'pointer', color: 'var(--foreground)',
    background: active ? 'color-mix(in srgb, currentColor 8%, transparent)' : 'transparent',
    transform: state.press ? 'scale(.94)' : 'none',
    outline: state.focus ? '2px solid var(--primary)' : 'none', outlineOffset: 1,
    transition: 'transform 160ms cubic-bezier(.23,1,.32,1), background-color 150ms cubic-bezier(.23,1,.32,1)',
  };
}

var EMPTY_RING = { state: 'unstarted', progress: null };

function makeProgressMark(store, themeStore, deps) {
  var Popover = pluginUi.Popover;
  var PopoverTrigger = pluginUi.PopoverTrigger;
  var PopoverContent = pluginUi.PopoverContent;
  return function ProgressMark(props) {
    var item = useProgressItem(store, props.sessionId);
    var theme = useHostTheme(themeStore);
    var openState = React.useState(false);
    var open = openState[0];
    var setOpen = openState[1];
    var pointer = React.useState({ hover: false, press: false, focus: false });
    var state = pointer[0];
    var setPointer = pointer[1];
    var mark = function (patch) { setPointer(function (prev) { return Object.assign({}, prev, patch); }); };
    if (!item && !props.isActive && !props.isHovered && !open && !state.focus) return null;
    var label = item ? ringLabel(item) : '未记录进度';
    var ring = h('button', {
      type: 'button', 'aria-label': label + (item ? '，点击查看' : '，点击创建'), title: label, 'data-progress-mark': props.sessionId, 'data-theme-mode': theme.mode,
      'data-hover': state.hover || open ? 'true' : 'false',
      onMouseEnter: function () { mark({ hover: true }); if (deps.prefetchCard) deps.prefetchCard(props.sessionId); },
      onMouseLeave: function () { mark({ hover: false, press: false }); },
      onPointerDown: function () { mark({ press: true }); if (deps.prefetchCard) deps.prefetchCard(props.sessionId); },
      onPointerUp: function () { mark({ press: false }); },
      onFocus: function (event) { mark({ focus: Boolean(event && event.target && typeof event.target.matches === 'function' && event.target.matches(':focus-visible')) }); },
      onBlur: function () { mark({ focus: false }); },
      style: ringButtonStyle(state, open),
    }, h(ProgressRing, { item: item || EMPTY_RING, theme: theme }));
    // A host without Popover (older than the plugin-ui this was written for): the ring still opens the workbench card.
    if (!Popover) return h('span', Object.assign({ 'data-progress-anchor': props.sessionId, onClickCapture: function () { deps.openCard(props.sessionId); } }, STOP_HANDLERS), ring);
    return h('span', Object.assign({ 'data-progress-anchor': props.sessionId, style: { display: 'inline-flex' } }, STOP_HANDLERS),
      h(Popover, { open: open, onOpenChange: setOpen },
        h(PopoverTrigger, { asChild: true }, ring),
        // The popover adds nothing but the original panel's lift: no padding, border or background of its own (the card has them)
        h(PopoverContent, Object.assign({ side: 'right', align: 'start', sideOffset: 8, 'data-progress-panel': props.sessionId,
          style: { width: PANEL_WIDTH, padding: 0, border: 0, background: 'transparent', borderRadius: 20, overflow: 'hidden',
            boxShadow: theme.mode === 'light' ? '0 14px 45px #26344520' : '0 16px 54px #0005' } }, STOP_HANDLERS),
          open ? h(deps.CompactCard, { sessionId: props.sessionId, title: props.title || '会话进度', maxHeight: popoverMaxHeight(),
            onClose: function () { setOpen(false); }, onOpened: function () { setOpen(false); } }) : null)));
  };
}

function ProgressTabIcon(props) {
  return h('svg', { viewBox: '0 0 24 24', width: props.size || 16, height: props.size || 16, fill: 'none', stroke: 'currentColor', strokeWidth: 1.8, strokeLinecap: 'round', 'aria-hidden': 'true' },
    h('circle', { cx: 12, cy: 12, r: 9, opacity: 0.3 }), h('path', { d: 'M12 3a9 9 0 0 1 9 9' }), h('path', { d: 'm8.5 12.5 2.5 2.5 4.5-5' }));
}


// ── The compact card: the shared card (installCodexSessionStatus) mounted directly in Shadow DOM ─────────────────────
var CARD_CACHE_TTL_MS = 3000;

function createCardCache(ctx) {
  var entries = new Map();
  var inFlight = new Map();
  function get(sessionId) {
    var entry = sessionId ? entries.get(sessionId) : null;
    return entry ? entry.payload : null;
  }
  function set(sessionId, payload) {
    if (sessionId && payload && payload.snapshot && payload.analysisState) {
      entries.set(sessionId, { payload: payload, fetchedAt: Date.now() });
    }
  }
  function invalidate(sessionId) {
    if (sessionId) entries.delete(sessionId);
    else entries.clear();
  }
  function fetch(sessionId, options) {
    if (!sessionId) return Promise.resolve({ ok: false, error: '请先打开一个会话' });
    var opts = options || {};
    var maxAgeMs = typeof opts.maxAgeMs === 'number' ? opts.maxAgeMs : CARD_CACHE_TTL_MS;
    var cached = entries.get(sessionId);
    if (!opts.force && cached && Date.now() - cached.fetchedAt < maxAgeMs) {
      return Promise.resolve({ ok: true, payload: cached.payload });
    }
    if (inFlight.has(sessionId)) return inFlight.get(sessionId);
    var promise = ctx.host.call('getCard', { sessionId: sessionId }).then(function (response) {
      if (response && response.status === 200 && response.body) {
        set(sessionId, response.body);
        return { ok: true, payload: response.body };
      }
      return { ok: false, error: (response && response.body && response.body.error) || '读取进度失败' };
    }, function (error) {
      return { ok: false, error: errorText(error, '读取进度失败') };
    }).then(function (result) {
      if (inFlight.get(sessionId) === promise) inFlight.delete(sessionId);
      return result;
    });
    inFlight.set(sessionId, promise);
    return promise;
  }
  function prefetch(sessionId) {
    if (sessionId) fetch(sessionId).catch(function () { /* prefetch is best-effort */ });
  }
  return { get: get, set: set, invalidate: invalidate, fetch: fetch, prefetch: prefetch };
}

function buildFallbackPayload(sessionId, item) {
  var key = JSON.stringify(['local', 'local:' + sessionId]);
  var records = {};
  if (item) {
    records[key] = { state: item.state, progress: typeof item.progress === 'number' ? item.progress : null, note: '', updatedAt: null, revision: 0 };
  }
  return {
    key: key,
    sessionId: sessionId,
    lang: 'zh',
    session: { key: key, capabilities: { read: true, save: true, clear: true, analyze: true, watch: true, locate: false, update: false } },
    analysisState: { revision: -1, timeline: [], tasks: [] },
    snapshot: { version: 1, revision: -1, lang: 'zh', records: records, analyzingKeys: [] },
  };
}

// The original panel is at most the window height minus a margin (max-height: calc(100vh - 16px)); the popover keeps the same room.
function popoverMaxHeight() {
  var viewport = typeof window !== 'undefined' && window.innerHeight ? window.innerHeight : 800;
  return Math.max(CARD_MIN_HEIGHT, viewport - 32);
}

function errorText(error, fallback) { return (error && error.message) || fallback; }

function showCardMessage(container, text) {
  if (!container) return;
  container.textContent = '';
  if (typeof document !== 'undefined' && typeof document.createElement === 'function') {
    var line = document.createElement('div');
    line.textContent = text;
    line.style.cssText = 'padding:14px 16px;font:13px/1.5 system-ui,sans-serif;color:var(--muted-foreground,#888)';
    container.appendChild(line);
  } else {
    container.textContent = text;
  }
}

function makeCompactCard(ctx, store, themeStore, deps) {
  var useLayout = React.useLayoutEffect || React.useEffect;
  return function CompactCard(props) {
    var sessionId = props.sessionId ? String(props.sessionId) : '';
    var title = props.title || '会话进度';
    var maxHeight = typeof props.maxHeight === 'number' && props.maxHeight > 0 ? Math.floor(props.maxHeight) : 0;
    var containerRef = React.useRef(null);
    var apiRef = React.useRef(null);
    var canOpen = Boolean(ctx.workbench && typeof ctx.workbench.open === 'function');
    var live = React.useRef({ sessionId: sessionId, title: title, onClose: props.onClose, onOpened: props.onOpened });
    live.current = { sessionId: sessionId, title: title, onClose: props.onClose, onOpened: props.onOpened };

    useLayout(function () {
      var container = containerRef.current;
      if (!container) return undefined;
      var disposed = false;
      container.textContent = '';

      if (!sessionId) {
        showCardMessage(container, '请先打开一个会话');
        return undefined;
      }
      var installCard = deps.installCard;
      if (typeof installCard !== 'function') {
        showCardMessage(container, '进度卡片不可用');
        return undefined;
      }

      var cached = deps.cardCache.get(sessionId);
      var initial = cached || buildFallbackPayload(sessionId, store.get(sessionId));
      var api = null;

      function handleSend(raw) {
        var message;
        try { message = JSON.parse(raw); } catch (_error) { return; }
        if (!message || typeof message !== 'object') return;
        if (message.type === 'panel-event' || message.type === 'cancel-request' || message.type === 'open-pane') {
          if (message.requestId && api) api.reply({ requestId: message.requestId, ok: true });
          return;
        }
        ctx.host.call('rpc', { message: message }).then(function (reply) {
          if (disposed || !api) return;
          var body = reply && reply.body;
          if (body) {
            deps.cardCache.set(sessionId, body);
            api.reply(body);
          }
        }, function (error) {
          if (!disposed && api) api.reply({ requestId: message.requestId, error: errorText(error, '请求失败') });
        });
      }

      api = installCard('', null, {
        container: container,
        key: initial.key,
        title: title,
        snapshot: initial.snapshot,
        analysisState: initial.analysisState,
        session: initial.session,
        theme: themeStore.get().mode,
        lang: 'zh',
        independent: true,
        streamConnected: true,
        presentation: deps.presentation,
        getAccent: function () { return themeStore.get().primary; },
        maxHeight: maxHeight,
        onClose: typeof live.current.onClose === 'function' ? function () { live.current.onClose(); } : undefined,
        openPane: canOpen ? function () {
          var opened = false;
          try { opened = ctx.workbench.open(CARD_KEY, { sessionId: live.current.sessionId }) === true; } catch (_error) { opened = false; }
          if (!opened) return Promise.reject(new Error('当前设备没有右侧栏'));
          if (typeof live.current.onOpened === 'function') live.current.onOpened();
          return Promise.resolve({ ok: true });
        } : undefined,
        send: function (raw) { Promise.resolve().then(function () { if (!disposed) handleSend(raw); }); },
      });
      apiRef.current = api;

      deps.cardCache.fetch(sessionId, { force: Boolean(cached) }).then(function (result) {
        if (disposed || !api) return;
        if (result.ok && result.payload) {
          api.receiveCardEvent({ snapshot: result.payload.snapshot, analysisState: result.payload.analysisState, session: result.payload.session });
        } else if (!cached && !store.get(sessionId)) {
          api.destroy();
          api = null;
          apiRef.current = null;
          showCardMessage(container, '读取进度失败：' + (result.error || ''));
        }
      });

      return function () {
        disposed = true;
        apiRef.current = null;
        if (api) {
          try { api.destroy(); } catch (_error) { /* the old card is gone either way */ }
          api = null;
        }
      };
    }, [sessionId, title, maxHeight, canOpen]);

    // pushes from the host half: this session changed (a run started or ended, the model or the user wrote), or the link came back
    React.useEffect(function () {
      var refresh = function () {
        if (!live.current.sessionId) return;
        deps.cardCache.fetch(live.current.sessionId, { force: true }).then(function (result) {
          if (result.ok && result.payload && apiRef.current) {
            apiRef.current.receiveCardEvent({ snapshot: result.payload.snapshot, analysisState: result.payload.analysisState, session: result.payload.session });
          }
        });
      };
      var offSession = ctx.host.on('session', function (payload) { if (payload && payload.sessionId === live.current.sessionId) refresh(); });
      var offReconnect = ctx.host.on('host.reconnected', refresh);
      return function () { offSession(); offReconnect(); };
    }, [sessionId]);

    // light / dark and the accent follow the host page
    React.useEffect(function () {
      return themeStore.subscribe(function () {
        if (apiRef.current && typeof apiRef.current.setTheme === 'function') {
          try { apiRef.current.setTheme(themeStore.get().mode); } catch (_error) { /* cosmetic */ }
        }
      });
    }, []);

    // The frame is the card and nothing else: the shared card draws its own surface, border and corner buttons, as in the original.
    return h('div', { 'data-progress-card': sessionId, ref: containerRef, style: { width: PANEL_WIDTH, maxWidth: '100%' } });
  };
}

// ── The /things command card (slot conversation.chat.commandview, key "things") ────────────────────────────────────────
function makeCommandCard(deps) {
  return function ThingsCommandCard(props) {
    var node = props && props.node ? props.node : {};
    var sessionId = props && props.sessionId ? String(props.sessionId) : '';
    var failed = node.status === 'error';
    var message = node.result && typeof node.result.text === 'string' ? node.result.text : '';
    var current = pluginClient.useCurrentSession();
    // the command ran in the open conversation, so its title is the card's title (the original shows the session title, not a label)
    var title = current && current.id && String(current.id) === sessionId && current.title ? String(current.title) : '会话进度';
    // no wrapper: the card is the surface, like the card in the original popover (only 在侧栏打开 in its corner, no ×)
    return h('div', { 'data-things-command': node.id || '', style: { display: 'flex', flexDirection: 'column', gap: 6 } },
      failed ? h('div', { role: 'alert', style: { fontSize: 13, color: 'var(--destructive, #d33)' } }, message || '命令执行失败') : null,
      sessionId ? h(deps.CompactCard, { sessionId: sessionId, title: title }) : h('div', { style: { fontSize: 13, color: 'var(--muted-foreground)' } }, '请先打开一个会话'));
  };
}

// ── The settings panel (slot plugins.bundle.config): which model "更新进度" asks ───────────────────────────────────────
var BACKGROUND_CHOICE = '__background__';

function modelOptionLabel(model) { return model.provider ? model.label + ' · ' + model.provider : model.label; }

function makeAnalysisSettings(ctx) {
  var Button = pluginUi.Button;
  var field = { width: '100%', maxWidth: 420, height: 34, padding: '0 8px', borderRadius: 6, border: '1px solid var(--border)', background: 'var(--background)', color: 'var(--foreground)', fontSize: 14 };
  return function AnalysisSettings() {
    var loaded = React.useState(null);
    var payload = loaded[0];
    var setPayload = loaded[1];
    var choiceState = React.useState(BACKGROUND_CHOICE);
    var choice = choiceState[0];
    var setChoice = choiceState[1];
    var busyState = React.useState(false);
    var busy = busyState[0];
    var setBusy = busyState[1];
    var messageState = React.useState({ text: '', error: false });
    var message = messageState[0];
    var setMessage = messageState[1];

    var apply = React.useCallback(function (body, keepChoice) {
      setPayload(body);
      if (!keepChoice) setChoice(body.settings && body.settings.mode === 'pinned' ? body.settings.agentId : BACKGROUND_CHOICE);
    }, []);
    var load = React.useCallback(function (keepChoice) {
      setBusy(true);
      return ctx.host.call('getSettings', {}).then(function (response) {
        if (response && response.status === 200 && response.body) { apply(response.body, keepChoice); setMessage({ text: '', error: false }); }
        else setMessage({ text: (response && response.body && response.body.error) || '读取设置失败', error: true });
      }, function (error) { setMessage({ text: '读取设置失败：' + errorText(error, ''), error: true }); }).then(function () { setBusy(false); });
    }, [apply]);
    React.useEffect(function () { load(false); }, [load]);

    var saved = payload && payload.settings ? payload.settings : { mode: 'background', agentId: '' };
    var savedChoice = saved.mode === 'pinned' ? saved.agentId : BACKGROUND_CHOICE;
    var dirty = Boolean(payload) && choice !== savedChoice;
    var models = payload && Array.isArray(payload.models) ? payload.models : [];
    var inList = function (id) { return models.some(function (model) { return model.agentId === id; }); };

    var save = function () {
      var pinned = choice !== BACKGROUND_CHOICE;
      var model = pinned ? models.filter(function (item) { return item.agentId === choice; })[0] : null;
      var args = pinned ? { mode: 'pinned', agentId: choice, label: model ? model.label : (saved.agentId === choice ? saved.label : '') } : { mode: 'background' };
      setBusy(true);
      ctx.host.call('saveSettings', args).then(function (response) {
        if (response && response.status === 200 && response.body) { apply(response.body, false); setMessage({ text: '已保存，下次更新进度时生效', error: false }); }
        else setMessage({ text: (response && response.body && response.body.error) || '保存失败', error: true });
      }, function (error) { setMessage({ text: '保存失败：' + errorText(error, ''), error: true }); }).then(function () { setBusy(false); });
    };

    var options = [h('option', { key: BACKGROUND_CHOICE, value: BACKGROUND_CHOICE }, '跟随后台默认（与会话标题生成相同）')];
    models.forEach(function (model) { options.push(h('option', { key: model.agentId, value: model.agentId }, modelOptionLabel(model))); });
    if (choice !== BACKGROUND_CHOICE && !inList(choice)) {
      options.push(h('option', { key: choice, value: choice }, ((saved.agentId === choice && saved.label) || choice) + '（当前不可用）'));
    }

    return h('div', { 'data-analysis-settings': '', style: { display: 'flex', flexDirection: 'column', gap: 10, padding: '4px 0' } },
      h('div', { style: { fontSize: 15 } }, '更新进度使用的模型'),
      h('div', { style: { fontSize: 13, color: 'var(--muted-foreground)', lineHeight: 1.6 } }, '点击“更新进度”时，由后台模型读取整段对话并整理事项清单，不影响当前会话使用的模型'),
      h('select', { 'aria-label': '更新进度使用的模型', value: choice, disabled: busy || !payload, onChange: function (event) { setChoice(event.target.value); }, style: field }, options),
      payload && payload.modelsError ? h('div', { role: 'alert', style: { fontSize: 13, color: 'var(--destructive, #d33)' } }, payload.modelsError) : null,
      saved.mode === 'pinned' && payload && payload.pinnedAvailable === false
        ? h('div', { role: 'alert', style: { fontSize: 13, color: 'var(--destructive, #d33)' } }, '已钉住的模型当前不可用，更新进度会失败；请改回跟随后台默认或另选模型') : null,
      h('div', { style: { display: 'flex', gap: 8, alignItems: 'center' } },
        h(Button, { type: 'button', size: 'sm', className: 'font-normal', disabled: busy || !dirty, onClick: save }, '保存'),
        h(Button, { type: 'button', size: 'sm', variant: 'outline', className: 'font-normal', disabled: busy, onClick: function () { load(true); } }, '刷新模型'),
        message.text ? h('span', { role: message.error ? 'alert' : 'status', style: { fontSize: 13, color: message.error ? 'var(--destructive, #d33)' : 'var(--muted-foreground)' } }, message.text) : null));
  };
}

// ── The workbench card ─────────────────────────────────────────────────────────────────────────────────────────────
function makeProgressCard(ctx, deps) {
  var EmbeddedPage = pluginUi.EmbeddedPage;
  var Dialog = pluginUi.Dialog;
  var DialogContent = pluginUi.DialogContent;
  var DialogHeader = pluginUi.DialogHeader;
  var DialogTitle = pluginUi.DialogTitle;
  var DialogDescription = pluginUi.DialogDescription;
  var DialogFooter = pluginUi.DialogFooter;
  var Button = pluginUi.Button;

  return function ProgressCard() {
    var current = pluginClient.useCurrentSession();
    var sessionId = current && current.id ? String(current.id) : '';
    var title = current && current.title ? String(current.title) : '';
    var handleRef = React.useRef(null);
    var live = React.useRef({ sessionId: sessionId, title: title });
    live.current = { sessionId: sessionId, title: title };
    var confirmState = React.useState(null);
    var pendingConfirm = confirmState[0];
    var setPendingConfirm = confirmState[1];
    var html = React.useMemo(function () { return composeSidebarHtml(deps.sidebarHtml, deps.themeStore.get()); }, []);
    var post = React.useCallback(function (message) { try { handleRef.current && handleRef.current.post(message); } catch (_error) { /* the page may be gone */ } }, []);

    var reply = React.useCallback(function (id, response) { post({ kind: 'result', id: id, response: response }); }, [post]);

    var handleCall = React.useCallback(function (message) {
      var op = message.op;
      var args = message.args && typeof message.args === 'object' ? message.args : {};
      var target = typeof args.conversationId === 'string' && args.conversationId ? args.conversationId : live.current.sessionId;
      var titleFor = target === live.current.sessionId ? live.current.title : '';
      var respondError = function (error) { reply(message.id, { status: 500, body: { error: (error && error.message) || '操作失败' } }); };
      if (op === 'confirm') { setPendingConfirm({ id: message.id, text: String(args.text || '确定要继续吗？') }); return; }
      if (op === 'ticket') { reply(message.id, { status: 200, body: { ok: true, ticket: 'oktamind-local', origin: 'oktamind://plugin', conversationId: target } }); return; }
      if (op === 'session') {
        ctx.host.call('getSession', { sessionId: target, title: titleFor }).then(function (response) { reply(message.id, response); }, respondError);
      } else if (op === 'action') {
        var action = args.action;
        ctx.host.call('performAction', { sessionId: target, action: action, payload: Object.assign({}, args.payload || {}, { title: titleFor }) }).then(function (response) {
          reply(message.id, response);
          if (action === 'analyze' && response && response.status === 200) {
            // The host half runs the update; this answer already carries the state ("updating", or the failure). Later changes arrive as pushes.
            if (response.body && response.body.session) post({ kind: 'event', event: 'change', data: response.body.session });
          }
        }, respondError);
      } else if (op === 'locate') {
        ctx.host.call('locate', { sessionId: target, source: args.source }).then(function (response) { reply(message.id, response); }, respondError);
      } else {
        reply(message.id, { status: 404, body: { error: 'Not found' } });
      }
    }, [post, reply]);

    var onMessage = React.useCallback(function (data) {
      if (!data || typeof data !== 'object') return;
      if (data.kind === 'ready') {
        post({ kind: 'init', conversationId: live.current.sessionId, title: live.current.title, theme: deps.themeStore.get() });
      } else if (data.kind === 'call') {
        handleCall(data);
      }
    }, [post, handleCall]);

    // session switch
    React.useEffect(function () { post({ kind: 'conversation', conversationId: sessionId, title: title }); }, [sessionId, title, post]);

    // pushes from the host half: the open session's changes, and a refresh after a reconnect
    React.useEffect(function () {
      var offSession = ctx.host.on('session', function (payload) {
        if (!payload || payload.sessionId !== live.current.sessionId || !payload.session) return;
        post({ kind: 'event', event: 'change', data: Object.assign({}, payload.session, live.current.title ? { title: live.current.title } : {}) });
      });
      var offReconnect = ctx.host.on('host.reconnected', function () {
        if (!live.current.sessionId) return;
        ctx.host.call('getSession', { sessionId: live.current.sessionId, title: live.current.title }).then(function (response) {
          if (response && response.status === 200 && response.body && response.body.session) post({ kind: 'event', event: 'change', data: response.body.session });
        }, function () { /* the next push or switch refreshes it */ });
      });
      return function () { offSession(); offReconnect(); };
    }, [post]);

    // theme follows the app (light / dark / accent)
    React.useEffect(function () { return deps.themeStore.subscribe(function () { post({ kind: 'theme', theme: deps.themeStore.get() }); }); }, [post]);

    var settle = function (confirmed) {
      var asked = pendingConfirm;
      setPendingConfirm(null);
      if (asked) reply(asked.id, { status: 200, body: { confirmed: confirmed } });
    };

    return h(React.Fragment, null,
      h(EmbeddedPage, { html: html, title: '会话进度', className: 'h-full w-full', onMessage: onMessage, handleRef: handleRef }),
      h(Dialog, { open: Boolean(pendingConfirm), onOpenChange: function (open) { if (!open) settle(false); } },
        h(DialogContent, null,
          h(DialogHeader, null, h(DialogTitle, null, '清除进度'), h(DialogDescription, null, pendingConfirm ? pendingConfirm.text : '')),
          h(DialogFooter, null,
            h(Button, { variant: 'outline', onClick: function () { settle(false); } }, '取消'),
            h(Button, { variant: 'destructive', onClick: function () { settle(true); } }, '清除')))));
  };
}

// ── Entry ──────────────────────────────────────────────────────────────────────────────────────────────────────────
function apply(ctx) {
  var store = createProgressStore();
  var cardCache = createCardCache(ctx);
  var disposed = false;

  function resync(attempt) {
    ctx.host.call('watch', {}).then(function (response) {
      if (disposed) return;
      if (response && response.status === 200 && response.body) {
        cardCache.invalidate();
        store.replace(response.body.items || {});
      }
    }, function () {
      // The host half may still be starting; try a few more times, then rely on pushes and the next reconnect.
      if (!disposed && attempt < 3) setTimeout(function () { resync(attempt + 1); }, 1500 * (attempt + 1));
    });
  }

  ctx.host.on('summary', function (payload) {
    if (payload && payload.items) {
      Object.keys(payload.items).forEach(function (id) { cardCache.invalidate(id); });
      store.merge(payload.items);
    }
  });
  ctx.host.on('host.reconnected', function () { cardCache.invalidate(); resync(0); });
  resync(0);

  var themeStore = createThemeStore(readHostTheme);
  var presentation = typeof __AGENT_THINGS_FOUNDATION__ !== 'undefined' && __AGENT_THINGS_FOUNDATION__ && typeof __AGENT_THINGS_FOUNDATION__.createPresentation === 'function'
    ? __AGENT_THINGS_FOUNDATION__.createPresentation('zh')
    : null;
  var installCard = (ctx && typeof ctx._installCard === 'function' ? ctx._installCard : null)
    || (typeof __AGENT_THINGS_INSTALL_CARD__ === 'function' ? __AGENT_THINGS_INSTALL_CARD__ : null);
  var CompactCard = makeCompactCard(ctx, store, themeStore, {
    presentation: presentation,
    installCard: installCard,
    cardCache: cardCache,
  });
  var openCard = function (sessionId) {
    try { return Boolean(ctx.workbench && typeof ctx.workbench.open === 'function' && ctx.workbench.open(CARD_KEY, { sessionId: sessionId })); } catch (_error) { return false; }
  };

  ctx.slots.inject('sidebar.session.row.leading', function () {
    return ctx.slots.register({ name: 'progress-mark', id: 'progress-mark', order: 0 }, makeProgressMark(store, themeStore, { CompactCard: CompactCard, openCard: openCard, prefetchCard: cardCache.prefetch }));
  });
  ctx.slots.inject('sidebar.right.pane.tab', function () {
    return ctx.slots.register({ name: 'progress-card', key: CARD_KEY, title: '进度', icon: ProgressTabIcon }, makeProgressCard(ctx, { sidebarHtml: __AGENT_THINGS_SIDEBAR_HTML__, themeStore: themeStore }));
  });
  ctx.slots.inject('conversation.chat.commandview', function () {
    return ctx.slots.register({ name: 'things-command', key: 'things' }, makeCommandCard({ CompactCard: CompactCard }));
  });
  ctx.slots.inject('plugins.bundle.config', function () {
    return ctx.slots.register({ name: 'analysis-settings', key: ctx.pluginId || 'session-progress' }, makeAnalysisSettings(ctx));
  });

  return function teardown() { disposed = true; cardCache.invalidate(); store.clear(); };
}

module.exports = {
  apply: apply,
  version: typeof __AGENT_THINGS_VERSION__ === 'string' ? __AGENT_THINGS_VERSION__ : '',
  // Exposed for tests only; OKtaMind calls apply(ctx).
  _internals: { sidebarBridge: sidebarBridge, composeSidebarHtml: composeSidebarHtml, createProgressStore: createProgressStore, createThemeStore: createThemeStore, createCardCache: createCardCache, buildFallbackPayload: buildFallbackPayload, readHostTheme: readHostTheme, STATE_COLORS: STATE_COLORS },
};
