// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { Popup, isOverlayHistoryEntry } from '@fssrepository/myscoutee-components';
import { firstValueFrom } from 'rxjs';
import { ErrorHandler, InjectionToken, Injector, inject, effect } from './services.js';
import { signal, computed } from './reactive.js';
import { HttpBackend, HttpClient, HttpHeaders, HttpParams, HttpResponse, HttpErrorResponse } from './http.js';
import { Router } from './router.js';

afterEach(() => {
  vi.unstubAllGlobals();
  document.head.replaceChildren();
  history.replaceState(null, '', '/');
});

it('keeps store dependencies scoped, defers derived observers and disposes them', async () => {
  const events = [];
  class Source { id = signal('old'); }
  class Store {
    source = inject(Source);
    current = computed(() => this.source.id() + '!');
    constructor() { effect(() => events.push(this.current())); }
  }
  const scope = new Injector();
  const source = scope.get(Source);
  expect(scope.get(Store).source).toBe(source);
  expect(new Injector().get(Source)).not.toBe(source);
  source.id.set('Jim');
  await Promise.resolve();
  source.id.set('Ann');
  scope.destroy();
  source.id.set('Unseen');
  expect(events).toEqual(['Jim!', 'Ann!']);
});

it('keeps a subpath and query while opening and closing a popup route', async () => {
  document.head.innerHTML = '<base href="/sub/">';
  history.replaceState(null, '', '/sub/home?page=showcase&view=week');
  const router = new Router();
  expect(router.url).toBe('/home?page=showcase&view=week');
  await router.navigate(['/entry']);
  expect(location.pathname).toBe('/sub/entry');
  expect(router.url).toBe('/entry');
  router.ngOnDestroy();
});

it('preserves direct links when the host omits a base element', () => {
  history.replaceState(null, '', '/mcp/authorize?client_id=example');
  const router = new Router();
  expect(router.url).toBe('/mcp/authorize?client_id=example');
  router.ngOnDestroy();
});

it('replaces temporary overlay entries so Back goes from week to month and then day', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  history.replaceState(null, '', '/home?page=showcase&view=day');
  const router = new Router();
  const root = createRoot(document.createElement('div'));
  async function select(view) {
    await act(async () => root.render(createElement(Popup, { model: { title: 'Choose view' } })));
    expect(isOverlayHistoryEntry()).toBe(true);
    await router.navigateByUrl('/home?page=showcase&view=' + view);
    await act(async () => root.render(null));
    expect(isOverlayHistoryEntry()).toBe(false);
  }
  async function back() {
    const navigated = firstValueFrom(router.events);
    history.back();
    await navigated;
    return router.url;
  }
  try {
    await select('month');
    await select('week');
    expect(await back()).toBe('/home?page=showcase&view=month');
    expect(await back()).toBe('/home?page=showcase&view=day');
  } finally {
    await act(async () => root.unmount());
    router.ngOnDestroy();
  }
});

it('sends independent language headers while keeping the original cache policy', async () => {
  const fetch = vi.fn(async () => Response.json({}));
  vi.stubGlobal('fetch', fetch);
  const api = new HttpClient(new HttpBackend());
  const base = new HttpHeaders({ 'Cache-Control': 'no-cache' });
  const first = base.set('Accept-Language', 'hu-HU,en');
  const second = first.set('accept-language', 'de');
  for (const headers of [first, second, base]) {
    await firstValueFrom(api.get('/api/catalog', { headers }));
  }
  expect(fetch.mock.calls.map(([, options]) => options.headers.get('Accept-Language')))
    .toEqual(['hu-HU,en', 'de', null]);
  for (const [, options] of fetch.mock.calls) expect(options.headers.get('Cache-Control')).toBe('no-cache');
});

it('appends immutable paging parameters and keeps HTTP failures visible', async () => {
  const fetch = vi.fn().mockResolvedValueOnce(new Response('{"items":[]}'))
    .mockResolvedValueOnce(new Response('{"message":"Forbidden"}', { status: 403 }));
  vi.stubGlobal('fetch', fetch);
  const api = new HttpClient(new HttpBackend());
  const first = new HttpParams().set('pageSize', 10);
  expect(await firstValueFrom(api.get('/api/cards', { params: first.set('cursor', 'a + b') }))).toEqual({items: []});
  expect(fetch.mock.calls[0][0].searchParams.get('cursor')).toBe('a + b');
  expect(first.has('cursor')).toBe(false);
  await expect(firstValueFrom(api.get('/api/cards'))).rejects.toMatchObject({ status: 403, error: { message: 'Forbidden' } });
});

it('aborts the fetch when its owning stream is unsubscribed', () => {
  const fetch = vi.fn(() => new Promise(() => {}));
  vi.stubGlobal('fetch', fetch);
  const sub = new HttpClient(new HttpBackend()).get('/api/long-poll').subscribe();
  const signal = fetch.mock.calls[0][1].signal;
  expect(signal.aborted).toBe(false);
  sub.unsubscribe();
  expect(signal.aborted).toBe(true);
});

it('uses the cookie only for local state changes and respects explicit headers and empty responses', async () => {
  const fetch = vi.fn(async () => new Response(null, { status: 204 }));
  vi.stubGlobal('fetch', fetch);
  const api = new HttpClient(new HttpBackend());
  document.cookie = 'XSRF-TOKEN=sample%2Fvalue; Path=/';
  try {
    expect(await firstValueFrom(api.put('/api/profile', { name: 'Member' }))).toBeNull();
    await firstValueFrom(api.patch('/api/profile', { enabled: false }, {
      headers: { 'X-XSRF-TOKEN': 'explicit', 'Content-Type': 'application/merge-patch+json' }
    }));
    await firstValueFrom(api.delete('https://external.example.org/item'));
    await firstValueFrom(api.get('/api/profile'));
    const requests = fetch.mock.calls.map(([, request]) => request);
    expect(requests.map(request => request.method)).toEqual(['PUT', 'PATCH', 'DELETE', 'GET']);
    expect(requests.map(request => request.headers.get('X-XSRF-TOKEN'))).toEqual(['sample/value', 'explicit', null, null]);
    expect(requests[0].headers.get('Content-Type')).toBe('application/json');
    expect(requests[1].headers.get('Content-Type')).toBe('application/merge-patch+json');
    expect(requests[1].body).toBe('{"enabled":false}');
  } finally { document.cookie = 'XSRF-TOKEN=; Max-Age=0; Path=/'; }
});

it('preserves a failed gateway response as text but reports invalid successful JSON as a parse error', async () => {
  vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(new Response('Bad gateway', { status: 502 }))
    .mockResolvedValueOnce(new Response('Invalid JSON')));
  const api = new HttpClient(new HttpBackend());
  await expect(firstValueFrom(api.get('/api/posts'))).rejects.toMatchObject({ status: 502, error: 'Bad gateway' });
  await expect(firstValueFrom(api.get('/api/posts'))).rejects.toMatchObject({ status: 200, error: expect.any(SyntaxError) });
});

it('preserves response status conventions for application interceptors and structured errors', () => {
  const successful = new HttpResponse({ body: 'ok' });
  expect(successful).toMatchObject({ body: 'ok', status: 200, ok: true });
  expect(successful.headers).toBeInstanceOf(Headers);
  expect(new HttpResponse({ status: 302 }).ok).toBe(false);
  expect(new HttpResponse({ status: 102 }).ok).toBe(false);
  expect(new HttpErrorResponse({ status: 409, error: { message: 'Conflict' } }))
    .toMatchObject({ status: 409, message: 'Conflict', error: { message: 'Conflict' } });
});

it('keeps the original error and its stack when reporting service failures', () => {
  const report = vi.spyOn(console, 'error').mockImplementation(() => {});
  try {
    const failure = new Error('unhandled failure');
    new Injector().get(ErrorHandler).handleError(failure);
    expect(report).toHaveBeenCalledExactlyOnceWith(failure);
  } finally { report.mockRestore(); }
});

it('resolves optional dependencies with defaults, rejects missing required providers and drops queued work on teardown', async () => {
  const scope = new Injector();
  const missing = new InjectionToken('Missing adapter');
  const fallback = new InjectionToken('Default transport', { factory: () => ({ mode: 'local' }) });
  const observe = vi.fn();
  scope.run(() => {
    expect(inject(missing, { optional: true })).toBeNull();
    expect(() => inject(missing)).toThrow('Missing service Missing adapter');
    const transport = inject(fallback, { optional: true });
    expect(transport.mode).toBe('local');
    expect(inject(fallback, { optional: true })).toBe(transport);
    effect(observe);
  });
  scope.destroy();
  await Promise.resolve();
  expect(observe).not.toHaveBeenCalled();
});

it('preserves a path outside the configured subdirectory and refuses navigation through a foreign base URL', async () => {
  history.replaceState(null, '', '/other/profile?view=short#details');
  document.head.innerHTML = '<base href="https://cdn.example.org/application/">';
  const router = new Router();
  const changed = vi.fn();
  router.events.subscribe(changed);
  try {
    expect(router.url).toBe('/other/profile?view=short#details');
    await expect(router.navigateByUrl('/entry')).rejects.toThrow('External route');
    expect(changed).not.toHaveBeenCalled();
    expect(location.pathname).toBe('/other/profile');
  } finally { router.ngOnDestroy(); }
});
