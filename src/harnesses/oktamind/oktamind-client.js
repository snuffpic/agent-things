// Page half of the OKtaMind plugin. The build wraps this file in OKtaMind's client module format
// (`window.__ModuleLoader__.load({ id, factory(require) })`, see scripts/build-oktamind-plugin.cjs) and defines
//   __AGENT_THINGS_VERSION__       the plugin version
//   __AGENT_THINGS_SIDEBAR_HTML__  the shared progress sidebar (src/plugins/things/sidecars/things_board/index.html), OKtaMind-adjusted
// before it. It only uses what OKtaMind hands to plugins: `react`, `@oktamind/plugin-client`, `@oktamind/plugin-ui` and `ctx`.
//
// What it puts on screen
//   - a workbench card (slot sidebar.right.pane.tab) that embeds the shared sidebar in an EmbeddedPage;
//   - a small progress ring in front of every session row that has progress (slot sidebar.session.row.leading, native React, no iframe).
// How the sidebar talks to the host half: the sidebar still calls fetch('/api/...') and opens an EventSource, as it does in every host.
// `sidebarBridge` below runs inside the embedded page and answers those with messages; this file turns the messages into
// ctx.host.call(...) and turns ctx.host.on(...) pushes back into the events the sidebar expects.
/* global __AGENT_THINGS_VERSION__, __AGENT_THINGS_SIDEBAR_HTML__ */

var React = require('react');
var pluginClient = require('@oktamind/plugin-client');
var pluginUi = require('@oktamind/plugin-ui');

var h = React.createElement;

// Same colors as src/ui-foundation.cjs (a test pins the equality).
var STATE_COLORS = { unstarted: '#9098a2', unfinished: '#c89b38', completed: '#548eea', pushed: '#a17be3' };
var CONTINUE_PROMPT = '请更新当前会话的进度：先读取已有的进度清单，再结合之后的对话，用 update_session_tasks 提交新增和有变化的事项。';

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
    return call(op, args).then(function (reply) { return respond((reply && reply.status) || 200, reply && reply.body !== undefined ? reply.body : reply); },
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

  function switchConversation(id, title) {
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
  var root = document.documentElement;
  var read = function (name) {
    try { return toRgb(getComputedStyle(root).getPropertyValue(name)); } catch (_error) { return ''; }
  };
  var dark = Boolean(root.classList && root.classList.contains('dark'));
  return { mode: dark ? 'dark' : 'light', bg: read('--background'), fg: read('--foreground'), mutedFg: read('--muted-foreground'), primary: read('--primary'), onPrimary: read('--primary-foreground') };
}

function themeSignature(theme) { return [theme.mode, theme.bg, theme.fg, theme.mutedFg, theme.primary].join('|'); }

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

function ringColor(item) { return STATE_COLORS[item.state] || STATE_COLORS.unfinished; }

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
  var color = ringColor(item);
  return h('svg', { viewBox: '0 0 24 24', width: size, height: size, 'aria-hidden': 'true', focusable: 'false', style: { display: 'block', flex: 'none' } },
    h('circle', { cx: 12, cy: 12, r: 10, fill: 'none', stroke: color, strokeWidth: 2.4, opacity: progress === null ? 0.85 : 0.25 }),
    progress !== null && progress > 0
      ? h('circle', { cx: 12, cy: 12, r: 10, fill: 'none', stroke: color, strokeWidth: 2.4, strokeLinecap: 'round', strokeDasharray: (circumference * progress / 100) + ' ' + circumference, transform: 'rotate(-90 12 12)' })
      : null);
}

function useProgressItem(store, sessionId) {
  return React.useSyncExternalStore(store.subscribe, function () { return store.get(sessionId); }, function () { return null; });
}

function makeProgressMark(store) {
  return function ProgressMark(props) {
    var item = useProgressItem(store, props.sessionId);
    if (!item) return null; // no progress, nothing in the row
    return h('span', { role: 'img', 'aria-label': ringLabel(item), title: ringLabel(item), 'data-progress-mark': props.sessionId, style: { display: 'inline-flex', alignItems: 'center', marginRight: 4 } }, h(ProgressRing, { item: item }));
  };
}

function ProgressTabIcon(props) {
  return h('svg', { viewBox: '0 0 24 24', width: props.size || 16, height: props.size || 16, fill: 'none', stroke: 'currentColor', strokeWidth: 1.8, strokeLinecap: 'round', 'aria-hidden': 'true' },
    h('circle', { cx: 12, cy: 12, r: 9, opacity: 0.3 }), h('path', { d: 'M12 3a9 9 0 0 1 9 9' }), h('path', { d: 'm8.5 12.5 2.5 2.5 4.5-5' }));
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
    var html = React.useMemo(function () { return composeSidebarHtml(deps.sidebarHtml, readHostTheme()); }, []);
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
            // No analysis service here: put the request into the composer for the user to send; the model updates the list through the MCP tools.
            try { window.dispatchEvent(new CustomEvent('oktamind:insert-composer-text', { detail: { text: CONTINUE_PROMPT } })); } catch (_error) { /* no composer on this screen */ }
            // The sidebar disables its button while "updating"; give it the current state so it becomes usable again.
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
        post({ kind: 'init', conversationId: live.current.sessionId, title: live.current.title, theme: readHostTheme() });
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
    React.useEffect(function () {
      if (typeof MutationObserver !== 'function') return undefined;
      var last = themeSignature(readHostTheme());
      var observer = new MutationObserver(function () {
        var next = readHostTheme();
        var signature = themeSignature(next);
        if (signature === last) return;
        last = signature;
        post({ kind: 'theme', theme: next });
      });
      observer.observe(document.documentElement, { attributes: true, attributeFilter: ['class', 'style', 'data-theme'] });
      return function () { observer.disconnect(); };
    }, [post]);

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
  var disposed = false;

  function resync(attempt) {
    ctx.host.call('watch', {}).then(function (response) {
      if (disposed) return;
      if (response && response.status === 200 && response.body) store.replace(response.body.items || {});
    }, function () {
      // The host half may still be starting; try a few more times, then rely on pushes and the next reconnect.
      if (!disposed && attempt < 3) setTimeout(function () { resync(attempt + 1); }, 1500 * (attempt + 1));
    });
  }

  ctx.host.on('summary', function (payload) { if (payload && payload.items) store.merge(payload.items); });
  ctx.host.on('host.reconnected', function () { resync(0); });
  resync(0);

  ctx.slots.inject('sidebar.session.row.leading', function () {
    return ctx.slots.register({ name: 'progress-mark', id: 'progress-mark', order: 0 }, makeProgressMark(store));
  });
  ctx.slots.inject('sidebar.right.pane.tab', function () {
    return ctx.slots.register({ name: 'progress-card', key: 'progress', title: '进度', icon: ProgressTabIcon }, makeProgressCard(ctx, { sidebarHtml: __AGENT_THINGS_SIDEBAR_HTML__ }));
  });

  return function teardown() { disposed = true; store.clear(); };
}

module.exports = {
  apply: apply,
  version: typeof __AGENT_THINGS_VERSION__ === 'string' ? __AGENT_THINGS_VERSION__ : '',
  // Exposed for tests only; OKtaMind calls apply(ctx).
  _internals: { sidebarBridge: sidebarBridge, composeSidebarHtml: composeSidebarHtml, createProgressStore: createProgressStore, STATE_COLORS: STATE_COLORS, CONTINUE_PROMPT: CONTINUE_PROMPT },
};
