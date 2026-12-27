import { signal as value, computed as derive } from '@preact/signals-core';
import { useSyncExternalStore } from 'react';

// Present the callable, immutable snapshot interface used in Base stores to
// both their existing consumers and React's external store hook.
function readable(source) {
  const read = () => source.value;
  read.subscribe = notify => source.subscribe(notify);
  return read;
}

export function signal(initial) {
  const source = value(initial);
  const read = readable(source);
  return Object.assign(read, {
    asReadonly: () => readable(source),
    set(next) { source.value = next; },
    update(change) { source.value = change(source.peek()); }
  });
}

export const computed = project => readable(derive(project));

export function useSignal(read) {
  return useSyncExternalStore(read.subscribe, read, read);
}
