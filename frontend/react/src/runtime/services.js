import { effect as observe } from '@preact/signals-core';
import { Subject, takeUntil } from 'rxjs';
export { computed, signal } from './reactive.js';
export { untracked } from '@preact/signals-core';

export const DOCUMENT = Symbol('document');
export const Injectable = () => target => target;
export const Inject = () => () => {};

export class InjectionToken {
  constructor(name, options) {
    this.name = name;
    this.factory = options?.factory;
  }
}

export class ErrorHandler {
  handleError(error) { console.error(error); }
}

export class NgZone {
  runOutsideAngular(work) { return work(); }
}

export class DestroyRef {
  listeners = new Set();
  pending = new Set();
  schedule(work) {
    if (!this.pending.size) queueMicrotask(() => this.flush());
    this.pending.add(work);
  }
  flush() {
    for (const work of this.pending) {
      this.pending.delete(work);
      if (!this.destroyed) work();
    }
  }
  destroyed = false;
  onDestroy(work) {
    this.listeners.add(work);
    return () => this.listeners.delete(work);
  }
  destroy() {
    this.destroyed = true;
    for (const listener of this.listeners) listener();
    this.listeners.clear();
  }
}

let active;
export function inject(token, options) {
  if (options?.optional && !active.values.has(token) && !active.factories.has(token) && !token.factory) return null;
  return active.get(token);
}

// Shared repositories take synchronous dependencies at construction time.
// Keep the active scope on the stack only until each constructor returns.
export class Injector {
  values = new Map([[Injector, this], [DestroyRef, new DestroyRef()]]);
  factories = new Map();
  run(create) {
    const previous = active;
    active = this;
    try { return create(); } finally { active = previous; }
  }
  get(token) {
    if (!this.values.has(token)) {
      const create = this.factories.get(token) ?? token.factory;
      if (!create && typeof token !== 'function') throw new Error('Missing service ' + token.name);
      const instance = this.run(create ?? (() => new token()));
      this.values.set(token, instance);
      if (instance?.ngOnDestroy) this.get(DestroyRef).onDestroy(() => instance.ngOnDestroy());
    }
    return this.values.get(token);
  }
  destroy() { this.get(DestroyRef).destroy(); }
}

export function takeUntilDestroyed() {
  const end = new Subject();
  inject(DestroyRef).onDestroy(() => end.next());
  return takeUntil(end);
}

export function effect(work, { injector = active } = {}) {
  const owner = injector.get(DestroyRef);
  // Derived store fields finish initialization after their base constructor.
  owner.schedule(() => owner.onDestroy(observe(() => { work(); })));
}
