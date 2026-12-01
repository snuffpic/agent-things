'use strict';
// A small React stand-in for the OKtaMind plugin's page half: real hook semantics (state, refs, memo, effects with cleanups,
// useSyncExternalStore) and a tree you can walk and click, without a DOM. Components are plain functions, host elements are strings
// (or any non-function), so what a test sees is what the plugin asked the host to draw.
// It is not React: no reconciliation by key, no batching. It re-expands the whole tree on every state change and keeps hook state by tree path.

function createHarness() {
  const Fragment = Symbol('Fragment');
  const fibers = new Map();
  let active = null; // the fiber being rendered
  let rootElement = null;
  let rendering = false;
  let dirty = false;
  let tree = null;

  const flat = (items) => items.flat(Infinity).filter((item) => item !== undefined);
  const createElement = (type, props, ...children) => ({ $$element: true, type, props: props || {}, children: flat(children) });
  const isElement = (value) => Boolean(value && value.$$element);
  const sameDeps = (a, b) => Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((value, index) => Object.is(value, b[index]));

  function takeHook() {
    const fiber = active;
    if (!fiber) throw new Error('hooks can only run while a component renders');
    const index = fiber.cursor;
    fiber.cursor += 1;
    return { fiber, index };
  }
  const useState = (initial) => {
    const { fiber, index } = takeHook();
    if (!(index in fiber.hooks)) fiber.hooks[index] = { value: typeof initial === 'function' ? initial() : initial };
    const hook = fiber.hooks[index];
    const set = (next) => {
      const value = typeof next === 'function' ? next(hook.value) : next;
      if (Object.is(value, hook.value)) return;
      hook.value = value;
      rerender();
    };
    return [hook.value, set];
  };
  const useRef = (initial) => {
    const { fiber, index } = takeHook();
    if (!(index in fiber.hooks)) fiber.hooks[index] = { ref: { current: initial } };
    return fiber.hooks[index].ref;
  };
  const useMemo = (factory, deps) => {
    const { fiber, index } = takeHook();
    const hook = fiber.hooks[index];
    if (hook && sameDeps(hook.deps, deps)) return hook.value;
    const value = factory();
    fiber.hooks[index] = { value, deps };
    return value;
  };
  const useCallback = (callback, deps) => useMemo(() => callback, deps);
  const useEffect = (effect, deps) => {
    const { fiber, index } = takeHook();
    const hook = fiber.hooks[index] || (fiber.hooks[index] = { deps: undefined, cleanup: null, ran: false });
    if (hook.ran && deps && sameDeps(hook.deps, deps)) return;
    fiber.pending.push(() => {
      if (typeof hook.cleanup === 'function') hook.cleanup();
      hook.cleanup = effect() || null;
    });
    hook.deps = deps;
    hook.ran = true;
  };
  const useSyncExternalStore = (subscribe, getSnapshot) => {
    const { fiber, index } = takeHook();
    const hook = fiber.hooks[index] || (fiber.hooks[index] = { subscribed: false, cleanup: null });
    if (!hook.subscribed) {
      hook.subscribed = true;
      fiber.pending.push(() => { hook.cleanup = subscribe(() => rerender()); });
    }
    return getSnapshot();
  };

  function expand(node, path) {
    if (node === null || node === undefined || node === false || node === true) return null;
    if (typeof node === 'string' || typeof node === 'number') return node;
    if (Array.isArray(node)) return node.map((child, index) => expand(child, `${path}.${index}`)).filter((child) => child !== null);
    if (!isElement(node)) return null;
    if (typeof node.type === 'function') {
      let fiber = fibers.get(path);
      if (!fiber) { fiber = { hooks: [], cursor: 0, pending: [], path }; fibers.set(path, fiber); }
      fiber.cursor = 0;
      fiber.seen = true;
      const previous = active;
      active = fiber;
      let output;
      try { output = node.type({ ...node.props, children: node.children.length === 1 ? node.children[0] : node.children }); } finally { active = previous; }
      return expand(output, `${path}>`);
    }
    const children = node.children.map((child, index) => expand(child, `${path}/${index}`)).flat().filter((child) => child !== null);
    if (node.type === Fragment) return children;
    if (node.props?.ref && typeof node.props.ref === 'object' && !node.props.ref.current) {
      node.props.ref.current = { nodeType: 1, textContent: '', children: [], append(...nodes) { this.children.push(...nodes); }, appendChild(n) { this.children.push(n); return n; }, setAttribute() {}, removeAttribute() {} };
    }
    return { type: node.type, props: node.props, children };
  }

  function runEffects() {
    for (const fiber of fibers.values()) {
      const batch = fiber.pending.splice(0);
      for (const run of batch) run();
    }
  }
  function render() {
    for (const fiber of fibers.values()) fiber.seen = false;
    tree = expand(rootElement, 'r');
    for (const [path, fiber] of [...fibers]) {
      if (fiber.seen) continue;
      for (const hook of fiber.hooks) if (hook && typeof hook.cleanup === 'function') hook.cleanup();
      fibers.delete(path);
    }
    return tree;
  }
  function rerender() {
    if (!rootElement) return;
    if (rendering) { dirty = true; return; }
    rendering = true;
    try {
      let rounds = 0;
      do {
        dirty = false;
        render();
        runEffects();
        rounds += 1;
        if (rounds > 50) throw new Error('too many re-renders');
      } while (dirty || [...fibers.values()].some((fiber) => fiber.pending.length));
    } finally { rendering = false; }
  }

  const React = { createElement, Fragment, useState, useRef, useMemo, useCallback, useEffect, useLayoutEffect: useEffect, useSyncExternalStore };

  function mount(element) {
    rootElement = element;
    rerender();
    return {
      tree: () => tree,
      update: (next) => { if (next) rootElement = next; rerender(); },
      find: (predicate) => findAll(tree, predicate)[0] || null,
      findAll: (predicate) => findAll(tree, predicate),
      unmount: () => {
        rootElement = null;
        for (const fiber of fibers.values()) for (const hook of fiber.hooks) if (hook && typeof hook.cleanup === 'function') hook.cleanup();
        fibers.clear();
        tree = null;
      },
    };
  }
  return { React, mount };
}

function findAll(node, predicate, found = []) {
  if (Array.isArray(node)) { node.forEach((child) => findAll(child, predicate, found)); return found; }
  if (!node || typeof node !== 'object') return found;
  if (predicate(node)) found.push(node);
  findAll(node.children, predicate, found);
  return found;
}

/** A click-like event whose propagation can be checked. */
function fakeEvent() {
  const event = { stopped: false, defaultPrevented: false, stopPropagation() { event.stopped = true; }, preventDefault() { event.defaultPrevented = true; } };
  return event;
}

const settle = () => new Promise((resolve) => setImmediate(resolve));

module.exports = { createHarness, findAll, fakeEvent, settle };
