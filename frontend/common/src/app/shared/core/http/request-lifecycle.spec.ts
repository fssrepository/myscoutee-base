import { concat, EMPTY, finalize, NEVER, of, Subject, throwError } from 'rxjs';
import { describe, expect, it, vi } from 'vitest';
import { requestWithAbort } from './request-lifecycle';

describe('requestWithAbort', () => {
  it('uses the supplied fallback only on empty completion', async () => {
    const empty = vi.fn(() => 'empty');
    await expect(requestWithAbort(of(false), undefined, empty)).resolves.toBe(false);
    expect(empty).not.toHaveBeenCalled();
    await expect(requestWithAbort(EMPTY, undefined, empty)).resolves.toBe('empty');
    expect(empty).toHaveBeenCalledOnce();
  });

  it('keeps cancellation separate from an empty response', async () => {
    const controller = new AbortController();
    const empty = vi.fn();
    const pending = requestWithAbort(NEVER, controller.signal, empty);
    controller.abort();
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
    expect(empty).not.toHaveBeenCalled();
  });

  it('keeps the first result of a cached request even when its refresh fails', async () => {
    const controller = new AbortController();
    const empty = vi.fn(() => 'empty');
    const source = concat(of('cached', 'updated'), throwError(() => new Error('offline')));
    const response = requestWithAbort(source, controller.signal, empty);
    controller.abort();
    await expect(response).resolves.toBe('cached');
    expect(empty).not.toHaveBeenCalled();
  });

  it('rejects on empty completion when there is no fallback instead of leaving the caller suspended', async () => {
    const response = requestWithAbort(EMPTY);
    const nextTask = new Promise(resolve => setTimeout(() => resolve('request still pending'), 0));
    await expect(Promise.race([response, nextTask])).rejects.toBeInstanceOf(Error);
  });

  it('releases a synchronous multi-value source even when it stays open after its first result', async () => {
    const release = vi.fn();
    const source = concat(of('cached', 'fresh'), NEVER).pipe(finalize(release));
    await expect(requestWithAbort(source)).resolves.toBe('cached');
    expect(release).toHaveBeenCalledOnce();
  });

  it('stops listening to later updates on a shared response stream without closing other readers', async () => {
    const stream = new Subject<string>();
    const release = vi.fn();
    const background = vi.fn();
    const reader = stream.subscribe(background);
    try {
      const response = requestWithAbort(stream.pipe(finalize(release)), new AbortController().signal);
      stream.next('first');
      stream.next('second');
      await expect(response).resolves.toBe('first');
      expect(release).toHaveBeenCalledOnce();
      expect(background.mock.calls).toEqual([['first'], ['second']]);
    } finally { reader.unsubscribe(); stream.complete(); }
  });
  it('does not subscribe to a cancelled request and propagates errors from the empty callback', async () => {
    const controller = new AbortController();
    controller.abort();
    const teardown = vi.fn();
    await expect(requestWithAbort(NEVER.pipe(finalize(teardown)), controller.signal)).rejects.toMatchObject({ name: 'AbortError' });
    expect(teardown).not.toHaveBeenCalled();
    await expect(requestWithAbort(EMPTY, undefined, () => { throw new Error('fallback failed'); }))
      .rejects.toThrow('fallback failed');
  });
});
