import { EMPTY, NEVER, of } from 'rxjs';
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
});
