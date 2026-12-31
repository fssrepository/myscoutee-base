import { environment, useEnvironment } from '../../../../environments/environment';
import { landingPagePath, checkDemoFailover, demoFailoverLocalUser, demoFailoverSeedWarmupNeeded, demoSeedUserIds, prepareDemoFailover } from './demo-failover';

describe('demo seed startup eligibility', () => {
  let previousDataSource: 'local' | 'http';
  let previousEnvironment: typeof environment;

  it('keeps an absolute route outside the configured application prefix', () => {
    const base = document.createElement('base');
    base.href = '/embedded/';
    document.head.prepend(base);
    const previous = location.href;
    try {
      history.replaceState(null, '', '/outside/entry/');
      expect(landingPagePath()).toBe('/outside/entry');
    } finally {
      base.remove();
      history.replaceState(null, '', previous);
    }
  });

  it('keeps API and bootstrap changes on the selected host after startup', () => {
    const host = { ...environment };
    useEnvironment(host);
    environment.apiBaseUrl = '/other';
    environment.bootstrapOffsetInDays = 3;
    expect(host).toMatchObject({ apiBaseUrl: '/other', bootstrapOffsetInDays: 3 });
    host.apiBaseUrl = '/switched';
    expect(environment.apiBaseUrl).toBe('/switched');
  });

  beforeEach(async () => {
    previousDataSource = environment.activitiesDataSource;
    previousEnvironment = { ...environment };
    vi.stubGlobal('fetch', vi.fn().mockImplementation(async () => new Response(JSON.stringify({
      ready: true, checkedAt: Math.floor(Date.now() / 1000)
    }))));
    environment.activitiesDataSource = 'http';
    localStorage.clear();
    const snapshot = document.createElement('script');
    snapshot.id = 'myscoutee-runtime-status';
    snapshot.type = 'application/json';
    snapshot.textContent = JSON.stringify({ ready: true, checkedAt: Math.floor(Date.now() / 1000) });
    document.head.append(snapshot);
    await prepareDemoFailover();
  });

  afterEach(() => {
    environment.activitiesDataSource = previousDataSource;
    useEnvironment(previousEnvironment);
    vi.unstubAllGlobals();
    document.getElementById('myscoutee-runtime-status')?.remove();
    localStorage.clear();
  });

  it('does not evaluate demo builders for an anonymous startup', () => {
    expect(demoFailoverSeedWarmupNeeded()).toBe(false);
  });

  it.each(['authenticated'])('does not warm synthetic data for a %s session', kind => {
    localStorage.setItem('myscoutee.http.session.v1', JSON.stringify({ kind, userId: 'real-user' }));
    expect(demoFailoverSeedWarmupNeeded()).toBe(false);
  });

  it('preserves online prewarming for an eligible demo session', () => {
    localStorage.setItem('myscoutee.http.session.v1', JSON.stringify({ kind: 'demo', userId: 'demo-user' }));
    expect(demoFailoverSeedWarmupNeeded()).toBe(true);
  });

  it('does not prewarm local replacement data for a support session', () => {
    localStorage.setItem('myscoutee.http.session.v1', JSON.stringify({
      kind: 'demo', userId: 'demo-user', supportContext: { id: 'support-session' }
    }));
    expect(demoFailoverSeedWarmupNeeded()).toBe(false);
  });

  it('stops exposing a paired profile after another tab removes the local session and its mapping', async () => {
    const host = { ...environment, firebaseLoginEnabled: true, firebaseMessagingEnabled: true };
    const original = environment;
    useEnvironment(host);
    expect(environment).toBe(original);
    expect(environment.firebaseLoginEnabled).toBe(true);
    host.activitiesDataSource = 'local';
    expect(environment.activitiesDataSource).toBe('local');
    environment.activitiesDataSource = 'http';
    expect(host.activitiesDataSource).toBe('http');
    const [[remote, local]] = [...(await demoSeedUserIds())];
    const snapshot = document.getElementById('myscoutee-runtime-status')!;
    snapshot.textContent = JSON.stringify({ ready: false, checkedAt: Math.floor(Date.now() / 1000) });
    localStorage.setItem('myscoutee.http.session.v1', JSON.stringify({ kind: 'demo', userId: remote }));
    await prepareDemoFailover();
    expect(demoFailoverLocalUser()).toBe(local);
    expect(host).toMatchObject({ activitiesDataSource: 'local', firebaseLoginEnabled: false, firebaseMessagingEnabled: false });
    expect(environment).toEqual(host);
    localStorage.removeItem('myscoutee.demo.session.v1');
    localStorage.removeItem('myscoutee.demo.failover.pair');
    expect(demoFailoverLocalUser()).toBeNull();
    const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible');
    try {
      await checkDemoFailover();
      expect(fetch).not.toHaveBeenCalled();
      expect(localStorage.getItem('myscoutee.demo.session.v1')).toBeNull();
    } finally { visibility.mockRestore(); }
  });
});
