import { concat, defer, firstValueFrom, fromEvent, map, of, takeUntil, type Observable } from 'rxjs';

export function requestWithAbort<T, E = never>(request$: Observable<T>, signal?: AbortSignal, onEmpty?: () => E): Promise<T | E> {
  if (signal?.aborted) return Promise.reject(createAbortError());

  // firstValueFrom unsubscribes immediately. The fallback runs only on empty completion.
  const response$ = onEmpty ? concat(request$, defer(() => of(onEmpty()))) : request$;
  if (!signal) return firstValueFrom(response$);
  const abort$ = fromEvent(signal, 'abort').pipe(map(() => { throw createAbortError(); }));
  return firstValueFrom(response$.pipe(takeUntil(abort$)));
}

function createAbortError(): Error {
  const error = new Error('Request aborted.');
  error.name = 'AbortError';
  return error;
}
