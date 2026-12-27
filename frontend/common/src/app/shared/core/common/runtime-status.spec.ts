import { vi } from 'vitest';

// Each case represents a fresh page: adapters/storage scope are fixed at bootstrap.
describe('landing runtime status', () => {
  const base = document.baseURI;
  const snapshot = (ready: boolean, age = 0) => {
    let element = document.getElementById('myscoutee-runtime-status');
    if (!element) {
      element = document.createElement('script'); element.id = 'myscoutee-runtime-status';
      element.setAttribute('type', 'application/json'); document.head.append(element);
    }
    element.textContent = JSON.stringify({ ready, checkedAt: Math.floor(Date.now() / 1000) - age });
  };
  let mode: typeof import('../../../../environments/environment').environment;
  let failover: typeof import('./demo-failover');
  let connectivity: typeof import('./backend-connectivity');
  let fetchStatus: ReturnType<typeof vi.fn>;
  const response = (ready: boolean, age = 0) => new Response(JSON.stringify({
    ready, checkedAt: Math.floor(Date.now() / 1000) - age
  }), { headers: { Date: new Date().toUTCString() } });
  const httpSession = 'myscoutee.http.session.v1';
  const demoSession = 'myscoutee.demo.session.v1';
  const demoActor = 'myscoutee.demo.demo.active-user.v1';
  const pairKey = 'myscoutee.demo.failover.pair';
  const priorKey = 'myscoutee.demo.failover.local-session-before';
  const selectRemote = (userId: string) => localStorage.setItem(httpSession, JSON.stringify({ kind: 'demo', userId }));

  async function pairedSession() {
    const [remoteId, localId] = [...await failover.demoSeedUserIds()][0];
    selectRemote(remoteId);
    snapshot(false);
    await failover.prepareDemoFailover();
    expect(failover.demoFailoverLocalUser()).toBe(localId);
    return { remoteId, localId };
  }

  class FakeEventSource extends EventTarget {
    static instances: FakeEventSource[] = [];
    onerror: (() => void) | null = null;
    close = vi.fn();
    constructor(public url: string) { super(); FakeEventSource.instances.push(this); }
    status(ready: boolean, known = true) {
      this.dispatchEvent(new MessageEvent('status', { data: JSON.stringify({ ready, known }) }));
    }
  }

  beforeEach(async () => {
    vi.resetModules();
    FakeEventSource.instances = [];
    localStorage.clear();
    snapshot(true);
    vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible');
    vi.stubGlobal('location', { pathname: new URL(base).pathname, reload: vi.fn() });
    mode = (await import('../../../../environments/environment')).environment;
    Object.assign(mode, { activitiesDataSource: 'http',
      firebaseLoginEnabled: true, firebaseMessagingEnabled: true });
    fetchStatus = vi.fn().mockImplementation(async () => response(true));
    vi.stubGlobal('fetch', fetchStatus);
    failover = await import('./demo-failover');
    connectivity = await import('./backend-connectivity');
  });
  afterEach(() => {
    document.querySelector('[data-test-popup]')?.remove();
    document.getElementById('myscoutee-runtime-status')?.remove();
    localStorage.clear();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it.each(['missing', 'literal SSI'])('keeps the packaged native shell on HTTP for a %s runtime snapshot', async state => {
    vi.spyOn(navigator, 'userAgent', 'get').mockReturnValue('MyScouteeMobile/Android');
    const status = document.getElementById('myscoutee-runtime-status')!;
    if (state === 'missing') status.remove();
    else status.textContent = '<!--# include virtual="/runtime-status" -->';
    await failover.prepareDemoFailover();
    expect(mode.activitiesDataSource).toBe('http');
    expect(mode.firebaseLoginEnabled).toBe(true);
    expect(connectivity.frontendUnavailable()).toBe(false);
    expect(fetchStatus).not.toHaveBeenCalled();
  });

  it.each([false, true])('restores the original local selection only on a fresh healthy bootstrap (prior=%s)', async prior => {
    const previous = JSON.stringify({ kind: 'demo', userId: 'earlier', sessionId: 'earlier-id' });
    if (prior) {
      localStorage.setItem(demoSession, previous);
      localStorage.setItem(demoActor, 'earlier');
    }
    const { remoteId, localId } = await pairedSession();
    const replacement = localStorage.getItem(demoSession);
    expect(localStorage.getItem(demoActor)).toBe(localId);
    expect(JSON.parse(localStorage.getItem(pairKey)!)).toEqual({ http: remoteId, local: localId });
    await failover.checkDemoFailover();
    expect(fetchStatus).toHaveBeenCalledOnce();
    expect(location.reload).not.toHaveBeenCalled();
    mode.activitiesDataSource = 'http';
    await failover.prepareDemoFailover();
    expect(localStorage.getItem(demoSession)).toBe(replacement);
    snapshot(true);
    mode.activitiesDataSource = 'http';
    await failover.prepareDemoFailover();
    expect(localStorage.getItem(demoSession)).toBe(prior ? previous : null);
    expect(localStorage.getItem(demoActor)).toBe(prior ? 'earlier' : null);
    expect(localStorage.getItem(pairKey)).toBeNull();
    expect(localStorage.getItem(priorKey)).toBeNull();
    expect(failover.demoFailoverLocalUser()).toBeNull();
    expect(failover.demoFailoverSeedWarmupNeeded()).toBe(true);
  });

  it('switches demo accounts without replacing the saved pre-failover session with the first paired account', async () => {
    const original = JSON.stringify({ kind: 'demo', userId: 'prior-selection' });
    localStorage.setItem(demoSession, original);
    await pairedSession();
    const [remoteId, localId] = [...await failover.demoSeedUserIds()][1];
    selectRemote(remoteId);
    await failover.checkDemoFailover();
    expect(fetchStatus).not.toHaveBeenCalled();
    mode.activitiesDataSource = 'http';
    await failover.prepareDemoFailover();
    expect(failover.demoFailoverLocalUser()).toBe(localId);
    expect(JSON.parse(localStorage.getItem(priorKey)!)).toEqual({ session: original, actor: null });
    expect(JSON.parse(localStorage.getItem(pairKey)!)).toEqual({ http: remoteId, local: localId });
  });

  it('treats a missing local paired session as explicit logout without signing the user back in', async () => {
    await pairedSession();
    localStorage.removeItem(demoSession);
    await failover.checkDemoFailover();
    expect(fetchStatus).not.toHaveBeenCalled();
    mode.activitiesDataSource = 'http';
    await failover.prepareDemoFailover();
    expect(failover.demoFailoverEnabled()).toBe(false);
    expect(failover.demoFailoverLocalUser()).toBeNull();
    for (const key of [httpSession, demoSession, demoActor, pairKey, priorKey]) expect(localStorage.getItem(key)).toBeNull();
  });

  it('does not drop an unpaired local demo or invent a remote login on logout', async () => {
    const local = JSON.stringify({ kind: 'demo', userId: 'local-only' });
    localStorage.setItem(demoSession, local);
    snapshot(false);
    await failover.prepareDemoFailover();
    failover.endDemoFailoverSession();
    expect(localStorage.getItem(demoSession)).toBe(local);
    expect(localStorage.getItem(httpSession)).toBeNull();
    expect(localStorage.getItem(pairKey)).toBeNull();
  });

  it.each(['bad-session', JSON.stringify({ kind: 'demo', userId: 'no-local-pair' })])(
    'does not probe or replace an ineligible retained account %s', async session => {
      localStorage.setItem(httpSession, session);
      snapshot(false);
      await failover.prepareDemoFailover();
      await failover.checkDemoFailover();
      expect(mode.activitiesDataSource).toBe('http');
      expect(localStorage.getItem(httpSession)).toBe(session);
      expect(fetchStatus).not.toHaveBeenCalled();
      expect(location.reload).not.toHaveBeenCalled();
    }
  );

  it('defers a remote demo reload until all writes finish and the focused form is no longer being edited', async () => {
    const [userId] = [...await failover.demoSeedUserIds()][0];
    selectRemote(userId);
    vi.stubGlobal('location', { pathname: '/home', reload: vi.fn() });
    failover.trackDemoWrite(true);
    await failover.prepareDemoFailover();
    fetchStatus.mockImplementation(async () => response(false));
    failover.trackDemoWrite(true);
    failover.trackDemoWrite(true);
    failover.trackDemoWrite(false);
    await failover.checkDemoFailover();
    expect(location.reload).not.toHaveBeenCalled();
    failover.trackDemoWrite(false);
    const field = document.createElement('textarea');
    document.body.append(field);
    try {
      field.focus();
      await failover.checkDemoFailover();
      expect(location.reload).not.toHaveBeenCalled();
    } finally { field.remove(); }
    await failover.checkDemoFailover();
    expect(location.reload).toHaveBeenCalledOnce();
  });

  it('rechecks the HTTP actor when an outage response arrives after the account changed', async () => {
    const [userId] = [...await failover.demoSeedUserIds()][0];
    selectRemote(userId);
    await failover.prepareDemoFailover();
    let finish!: (value: Response) => void;
    fetchStatus.mockReturnValueOnce(new Promise<Response>(resolve => { finish = resolve; }));
    const pending = failover.checkDemoFailover();
    await vi.waitFor(() => expect(fetchStatus).toHaveBeenCalledOnce());
    selectRemote('other');
    finish(response(false));
    await pending;
    expect(location.reload).not.toHaveBeenCalled();
  });

  it('accepts a matching server clock, ignores malformed samples and keeps readiness unknown on HTTP failure', async () => {
    await failover.prepareDemoFailover();
    fetchStatus.mockResolvedValueOnce(new Response('invalid'))
      .mockResolvedValueOnce(new Response('unavailable', { status: 503 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ known: true, ready: false, checkedAt: 1_700_000_000 }),
        { headers: { Date: new Date(1_700_000_000_000).toUTCString() } }));
    await failover.checkDemoFailover();
    await failover.checkDemoFailover();
    expect(location.reload).not.toHaveBeenCalled();
    expect(connectivity.backendUnavailable()).toBe(false);
    await failover.checkDemoFailover();
    expect(connectivity.backendUnavailable()).toBe(true);
    expect(location.reload).toHaveBeenCalledOnce();
  });

  it('keeps frontend access available when the API snapshot is down', async () => {
    snapshot(false);
    await failover.prepareDemoFailover();
    expect(connectivity.backendUnavailable()).toBe(true);
    expect(connectivity.frontendUnavailable()).toBe(false);
    expect(mode.activitiesDataSource).toBe('local');
  });

  it('marks a cached offline shell as frontend-unavailable until the frontend responds', async () => {
    document.getElementById('myscoutee-runtime-status')!.textContent = 'null';
    await failover.prepareDemoFailover();
    expect(connectivity.frontendUnavailable()).toBe(true);
    fetchStatus.mockImplementation(async () => response(false));
    await failover.checkDemoFailover();
    expect(connectivity.frontendUnavailable()).toBe(false);
    expect(connectivity.backendUnavailable()).toBe(true);
    expect(location.reload).not.toHaveBeenCalled();
  });

  it('distinguishes a lost frontend connection from a responding frontend with a stopped API', async () => {
    snapshot(false);
    await failover.prepareDemoFailover();
    fetchStatus.mockRejectedValueOnce(new TypeError('Network unreachable'));
    await failover.checkDemoFailover();
    expect(connectivity.frontendUnavailable()).toBe(true);
    fetchStatus.mockImplementation(async () => response(false));
    await failover.checkDemoFailover();
    expect(connectivity.frontendUnavailable()).toBe(false);
    expect(connectivity.backendUnavailable()).toBe(true);
  });

  it('reads the HTML head immediately without waiting for a fetch or the poll', async () => {
    fetchStatus.mockReturnValue(new Promise(() => undefined));
    await failover.prepareDemoFailover();
    expect(mode.activitiesDataSource).toBe('http');
    expect(fetchStatus).not.toHaveBeenCalled();
  });

  it.each(['down', 'stale', 'invalid', 'missing'])('uses existing local adapters for an anonymous %s snapshot', async state => {
    snapshot(state !== 'down', state === 'stale' ? 30 : 0);
    if (state === 'invalid') document.getElementById('myscoutee-runtime-status')!.textContent = '<!--# include -->';
    if (state === 'missing') document.getElementById('myscoutee-runtime-status')!.remove();
    await failover.prepareDemoFailover();
    expect(fetchStatus).not.toHaveBeenCalled();
    expect(mode.activitiesDataSource).toBe('local');
    expect(mode.firebaseLoginEnabled).toBe(false);
    expect(connectivity.backendUnavailable()).toBe(true);
    expect(localStorage.length).toBe(0);
    expect(failover.demoFailoverLocalUser()).toBeNull();
  });

  it.each(['/home', '/admin', '/operator'])('retains a selected local demo on workspace reload at %s', async path => {
    snapshot(false);
    vi.stubGlobal('location', { pathname: path, reload: vi.fn() });
    const selected = JSON.stringify({ kind: 'demo', userId: 'selected-local-demo' });
    localStorage.setItem('myscoutee.demo.session.v1', selected);
    await failover.prepareDemoFailover();
    expect(mode.activitiesDataSource).toBe('local');
    expect(localStorage.getItem('myscoutee.demo.session.v1')).toBe(selected);
    expect(localStorage.getItem('myscoutee.http.session.v1')).toBeNull();
    expect(fetchStatus).not.toHaveBeenCalled();
  });

  it('keeps a retained real HTTP identity authoritative over a local demo on reload', async () => {
    snapshot(false);
    vi.stubGlobal('location', { pathname: '/admin', reload: vi.fn() });
    const real = JSON.stringify({ kind: 'authenticated', accessToken: 'app-token', expiresAt: '2099-07-29T12:00:00Z', profile: { id: 'real-user' }, sessionId: 'real-session' });
    localStorage.setItem('myscoutee.http.session.v1', real);
    localStorage.setItem('myscoutee.demo.session.v1', JSON.stringify({ kind: 'demo', userId: 'selected-local-demo' }));
    await failover.prepareDemoFailover();
    expect(mode.activitiesDataSource).toBe('http');
    expect(localStorage.getItem('myscoutee.http.session.v1')).toBe(real);
  });

  it('ends the paired HTTP demo on local logout and retains a newly selected local actor on reload', async () => {
    snapshot(false);
    const [httpId, localId] = [...await failover.demoSeedUserIds()][0];
    localStorage.setItem('myscoutee.http.session.v1', JSON.stringify({ kind: 'demo', userId: httpId }));
    await failover.prepareDemoFailover();
    expect(JSON.parse(localStorage.getItem('myscoutee.demo.session.v1')!).userId).toBe(localId);
    failover.endDemoFailoverSession();
    localStorage.removeItem('myscoutee.demo.session.v1');
    expect(localStorage.getItem('myscoutee.http.session.v1')).toBeNull();
    expect(localStorage.getItem('myscoutee.demo.failover.pair')).toBeNull();
    const next = JSON.stringify({ kind: 'demo', userId: 'selected-local-admin' });
    localStorage.setItem('myscoutee.demo.session.v1', next);
    mode.activitiesDataSource = 'http';
    vi.stubGlobal('location', { pathname: '/admin', reload: vi.fn() });
    await failover.prepareDemoFailover();
    expect(mode.activitiesDataSource).toBe('local');
    expect(localStorage.getItem('myscoutee.demo.session.v1')).toBe(next);
  });

  it('does not clear a different real identity when ending a local demo pair', async () => {
    snapshot(false);
    const [httpId] = [...await failover.demoSeedUserIds()][0];
    localStorage.setItem('myscoutee.http.session.v1', JSON.stringify({ kind: 'demo', userId: httpId }));
    await failover.prepareDemoFailover();
    const real = JSON.stringify({ kind: 'authenticated', accessToken: 'app-token', expiresAt: '2099-07-29T12:00:00Z', profile: { id: 'real-user' }, sessionId: 'real-session' });
    localStorage.setItem('myscoutee.http.session.v1', real);
    failover.endDemoFailoverSession();
    expect(localStorage.getItem('myscoutee.http.session.v1')).toBe(real);
  });

  it('returns from local landing to HTTP through one fresh bootstrap after recovery', async () => {
    snapshot(false);
    await failover.prepareDemoFailover();
    expect(mode.activitiesDataSource).toBe('local');
    await failover.checkDemoFailover();
    expect(location.reload).toHaveBeenCalledOnce();
    expect(`${fetchStatus.mock.calls[0][0]}`).toBe(new URL('/api/runtime-status', base).href);
    expect(fetchStatus.mock.calls[0][1].cache).toBe('no-store');
  });

  it.each(['ui-popup', 'firebase-auth-overlay', 'explanation-guide-overlay', 'explanation-guide-loading'])('defers landing recovery while %s is open', async popupClass => {
    await failover.prepareDemoFailover();
    const popup = document.createElement('div');
    popup.className = popupClass; popup.dataset['testPopup'] = '';
    document.body.append(popup);
    fetchStatus.mockImplementation(async () => response(false));
    await failover.checkDemoFailover();
    expect(connectivity.backendUnavailable()).toBe(true);
    expect(location.reload).not.toHaveBeenCalled();
    popup.remove();
    await failover.checkDemoFailover();
    expect(location.reload).toHaveBeenCalledOnce();
  });

  it('does not reload if Firebase login finishes during a pending anonymous readiness check', async () => {
    await failover.prepareDemoFailover();
    let complete!: (value: Response) => void;
    fetchStatus.mockReturnValue(new Promise<Response>(resolve => complete = resolve));
    const check = failover.checkDemoFailover();
    localStorage.setItem('myscoutee.http.session.v1', JSON.stringify({
      kind: 'authenticated', accessToken: 'app-token', expiresAt: '2099-07-29T12:00:00Z', profile: { id: 'real-user' }, sessionId: 'real-session'
    }));
    complete(response(false));
    await check;
    expect(location.reload).not.toHaveBeenCalled();
  });

  it('does not probe native GitHub Pages or rewrite a retained real identity', async () => {
    mode.activitiesDataSource = 'local';
    await failover.prepareDemoFailover();
    expect(fetchStatus).not.toHaveBeenCalled();
    mode.activitiesDataSource = 'http';
    const real = JSON.stringify({ kind: 'authenticated', accessToken: 'app-token', expiresAt: '2099-07-29T12:00:00Z', profile: { id: 'real-user' }, sessionId: 'real-session' });
    localStorage.setItem('myscoutee.http.session.v1', real);
    fetchStatus.mockImplementation(async () => response(false));
    await failover.prepareDemoFailover();
    expect(mode.activitiesDataSource).toBe('http');
    expect(localStorage.getItem('myscoutee.http.session.v1')).toBe(real);
    expect(localStorage.getItem('myscoutee.demo.session.v1')).toBeNull();
  });

  it('does not let an unrelated API response override a failed readiness sample', () => {
    connectivity.reportBackendReadiness(false);
    connectivity.reportBackendStatus(200);
    expect(connectivity.backendUnavailable()).toBe(true);
    connectivity.reportBackendReadiness(true);
    expect(connectivity.backendUnavailable()).toBe(false);
  });

  it('never overlaps samples and skips requests while hidden', async () => {
    await failover.prepareDemoFailover();
    let complete!: (value: Response) => void;
    fetchStatus.mockClear().mockReturnValue(new Promise<Response>(resolve => complete = resolve));
    const first = failover.checkDemoFailover();
    await failover.checkDemoFailover();
    expect(fetchStatus).toHaveBeenCalledOnce();
    complete(response(true)); await first;
    vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
    await failover.checkDemoFailover();
    expect(fetchStatus).toHaveBeenCalledOnce();
  });

  it('restarts streaming only on a persisted page restore and keeps the live stream authoritative over an older probe', async () => {
    vi.useFakeTimers();
    const browser = Object.assign(new EventTarget(), { setTimeout, clearTimeout });
    vi.stubGlobal('window', browser);
    vi.stubGlobal('EventSource', FakeEventSource);
    const registrations = vi.spyOn(document, 'addEventListener');
    try {
      await failover.prepareDemoFailover();
      failover.startDemoFailover();
      failover.startDemoFailover();
      const first = FakeEventSource.instances[0];
      browser.dispatchEvent(new Event('pagehide'));
      expect(first.close).toHaveBeenCalledOnce();
      browser.dispatchEvent(Object.assign(new Event('pageshow'), { persisted: false }));
      expect(FakeEventSource.instances).toHaveLength(1);
      browser.dispatchEvent(Object.assign(new Event('pageshow'), { persisted: true }));
      expect(FakeEventSource.instances).toHaveLength(2);
      const current = FakeEventSource.instances[1];
      current.dispatchEvent(new MessageEvent('ping', { data: JSON.stringify({ known: 'no', ready: false }) }));
      expect(connectivity.backendUnavailable()).toBe(false);
      current.status(true);
      await vi.advanceTimersByTimeAsync(0);
      fetchStatus.mockResolvedValueOnce(response(false));
      browser.dispatchEvent(new Event('online'));
      await vi.advanceTimersByTimeAsync(0);
      expect(fetchStatus).toHaveBeenCalledOnce();
      expect(connectivity.backendUnavailable()).toBe(false);
      fetchStatus.mockRejectedValueOnce(new Error('Probe interrupted'));
      current.onerror?.();
      await vi.advanceTimersByTimeAsync(0);
      expect(connectivity.frontendUnavailable()).toBe(false);
      expect(location.reload).not.toHaveBeenCalled();
    } finally {
      browser.dispatchEvent(new Event('pagehide'));
      for (const [type, listener, options] of registrations.mock.calls) document.removeEventListener(type, listener, options);
      vi.clearAllTimers();
      vi.useRealTimers();
    }
  });

  it.each(['disconnect', 'silent', 'unknown', 'malformed'])('retains confirmed readiness without reloading on %s status transport', async failure => {
    vi.useFakeTimers();
    vi.stubGlobal('EventSource', FakeEventSource);
    try {
      await failover.prepareDemoFailover();
      failover.startDemoFailover();
      const events = FakeEventSource.instances[0]!;
      events.status(true);
      if (failure === 'disconnect') events.onerror?.();
      if (failure === 'silent') await vi.advanceTimersByTimeAsync(45001);
      if (failure === 'unknown') events.status(false, false);
      if (failure === 'malformed') events.dispatchEvent(new MessageEvent('status', { data: 'invalid' }));
      await vi.advanceTimersByTimeAsync(10001);
      expect(connectivity.backendUnavailable()).toBe(false);
      expect(location.reload).not.toHaveBeenCalled();
      if (failure === 'disconnect') {
        expect(fetchStatus).toHaveBeenCalledOnce();
        expect(connectivity.frontendUnavailable()).toBe(false);
      } else expect(fetchStatus).not.toHaveBeenCalled();
      const reconnected = FakeEventSource.instances.at(-1)!;
      reconnected.status(true);
      await vi.advanceTimersByTimeAsync(0);
      expect(connectivity.backendUnavailable()).toBe(false);
      expect(location.reload).not.toHaveBeenCalled();
      reconnected.status(false);
      await vi.advanceTimersByTimeAsync(0);
      expect(location.reload).toHaveBeenCalledOnce();
    } finally {
      window.dispatchEvent(new Event('pagehide'));
      vi.clearAllTimers();
      vi.useRealTimers();
    }
  });

  it('reconnects a silent stream without polling or changing the last confirmed state', async () => {
    vi.useFakeTimers();
    vi.stubGlobal('EventSource', FakeEventSource);
    try {
      await failover.prepareDemoFailover();
      failover.startDemoFailover();
      const events = FakeEventSource.instances[0]!;
      expect(events.url).toBe(new URL('/api/runtime-status/events', base).href);
      events.status(true);
      await vi.advanceTimersByTimeAsync(11000);
      expect(fetchStatus).not.toHaveBeenCalled();
      expect(location.reload).not.toHaveBeenCalled();
      const popup = document.createElement('div');
      popup.className = 'ui-popup'; popup.dataset['testPopup'] = ''; document.body.append(popup);
      events.status(false);
      await vi.advanceTimersByTimeAsync(0);
      expect(connectivity.backendUnavailable()).toBe(true);
      expect(location.reload).not.toHaveBeenCalled();
      // An unknown sample cannot clear a confirmed outage either.
      events.status(true, false);
      await vi.advanceTimersByTimeAsync(0);
      expect(connectivity.backendUnavailable()).toBe(true);
      events.status(true);
      await vi.advanceTimersByTimeAsync(0);
      expect(connectivity.backendUnavailable()).toBe(false);
      events.onerror?.();
      expect(connectivity.backendUnavailable()).toBe(false);
      await vi.advanceTimersByTimeAsync(45001);
      expect(events.close).toHaveBeenCalledOnce();
      expect(FakeEventSource.instances).toHaveLength(2);
      expect(connectivity.backendUnavailable()).toBe(false);
      FakeEventSource.instances[1]!.status(false);
      await vi.advanceTimersByTimeAsync(0);
      expect(connectivity.backendUnavailable()).toBe(true);
      expect(location.reload).not.toHaveBeenCalled();
      // The disconnect checks frontend reachability once; a silent stream adds no polling.
      expect(fetchStatus).toHaveBeenCalledOnce();
    } finally {
      window.dispatchEvent(new Event('pagehide'));
      vi.clearAllTimers();
      vi.useRealTimers();
    }
  });

});
