import { TestBed } from '@platform/testing';

import { environment } from '../../../../../../environments/environment';
import { ROUTE_CONFIG } from '../../config';
import type { AppSession } from '../accounts/session.service';
import { SessionService } from '../accounts/session.service';
import { LocalRouteDelayService } from '../../../local/source/services/platform/route-delay.service';
import { RouteDelayService } from './route-delay.service';

describe('RouteDelayService', () => {
  const originalActivitiesDataSource = environment.activitiesDataSource;
  const originalFirebaseLoginEnabled = environment.firebaseLoginEnabled;
  let currentSession: AppSession | null;

  beforeEach(() => {
    currentSession = null;
    TestBed.configureTestingModule({
      providers: [
        {
          provide: SessionService,
          useValue: {
            currentSession: () => currentSession
          }
        }
      ]
    });
  });

  afterEach(() => {
    vi.useRealTimers();
    environment.activitiesDataSource = originalActivitiesDataSource;
    environment.firebaseLoginEnabled = originalFirebaseLoginEnabled;
    TestBed.resetTestingModule();
  });

  it('lets a local adapter reject a late result with a standard or route-specific abort reason', async () => {
    class LocalLookup extends LocalRouteDelayService {
      lookup(signal: AbortSignal, reason?: string) {
        return this.withRouteDelay(null, async () => {
          const value = await Promise.resolve('loaded');
          if (signal.aborted) throw this.createAbortError(reason);
          return value;
        }, signal);
      }
    }
    const adapter = TestBed.runInInjectionContext(() => new LocalLookup());
    for (const reason of [undefined, 'Left the page.']) {
      const controller = new AbortController();
      const pending = adapter.lookup(controller.signal, reason);
      controller.abort();
      await expect(pending).rejects.toMatchObject({ name: 'AbortError', message: reason ?? 'Request aborted.' });
    }
    await expect(adapter.lookup(new AbortController().signal)).resolves.toBe('loaded');
  });

  it('uses the shorter demo poll interval only in local mode, even with query parameters', () => {
    const service = TestBed.inject(RouteDelayService);
    environment.activitiesDataSource = 'local';
    expect(service.resolveIntervalMs('/notifications?bucket=new')).toBe(10000);
    expect(service.resolveIntervalMs('/auth/me/realtime/long-poll')).toBe(10000);
    expect(service.resolveIntervalMs('/auth/me/onboarding-draft-autosave')).toBe(30000);
    expect(service.resolveIntervalMs('/notifications-extra', 1250.9)).toBe(1250);
    expect(service.resolveIntervalMs('/auth/me', -10)).toBe(0);
    environment.activitiesDataSource = 'http';
    currentSession = { kind: 'demo', userId: 'demo' };
    expect(service.resolveIntervalMs('/notifications')).toBe(30000);
    expect(service.resolveIntervalMs('/auth/me/realtime/long-poll')).toBe(30000);
  });

  it('uses the caller timeout only for routes without a configured limit', () => {
    const service = TestBed.inject(RouteDelayService);
    const original = ROUTE_CONFIG.defaultRequestTimeoutMs;
    try {
      ROUTE_CONFIG.defaultRequestTimeoutMs = 0;
      expect(service.resolveRequestTimeoutMs('/auth/me', 4500.9)).toBe(4500);
      expect(service.resolveRequestTimeoutMs('/media/audio', 4500)).toBe(20000);
      expect(service.resolveRequestTimeoutMs('/media/images/import', 4500)).toBe(15000);
    } finally { ROUTE_CONFIG.defaultRequestTimeoutMs = original; }
  });

  it.each(['resolve', 'reject'])('settles a request exactly once if the timed-out task later chooses to %s', async mode => {
    vi.useFakeTimers();
    const service = TestBed.inject(RouteDelayService);
    let finish!: () => void;
    const task = new Promise<string>((resolve, reject) => {
      finish = () => mode === 'resolve' ? resolve('late') : reject(new Error('late'));
    });
    const finished = vi.fn();
    const failed = vi.fn();
    const response = service.withRequestTimeout('/auth/me', task, 'Profile timed out').then(finished, failed);
    await vi.advanceTimersByTimeAsync(2999);
    expect(failed).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    await response;
    expect(failed).toHaveBeenCalledExactlyOnceWith(new Error('Profile timed out'));
    finish();
    await vi.advanceTimersByTimeAsync(0);
    expect(finished).not.toHaveBeenCalled();
    expect(failed).toHaveBeenCalledOnce();
  });

  it('does not schedule a wait for a nonpositive delay or retain timers for aborted requests', async () => {
    vi.useFakeTimers();
    const service = TestBed.inject(RouteDelayService);
    const controller = new AbortController();
    const before = vi.getTimerCount();
    await service.waitForDelay(-100);
    const pending = service.waitForDelay(1000, controller.signal, 'Signed out');
    expect(vi.getTimerCount()).toBe(before + 1);
    controller.abort();
    await expect(pending).rejects.toMatchObject({ name: 'AbortError', message: 'Signed out' });
    await expect(service.waitForDelay(1000, controller.signal)).rejects.toMatchObject({
      name: 'AbortError', message: 'Request aborted.'
    });
    expect(vi.getTimerCount()).toBe(before);
  });

  it('keeps the original HTTP-build rule even for a demo session', () => {
    environment.activitiesDataSource = 'http';
    environment.firebaseLoginEnabled = true;
    currentSession = { kind: 'demo', userId: 'operator-demo-dev' };

    const service = TestBed.inject(RouteDelayService);

    expect(service.resolveDelayMs('/auth/me')).toBe(0);
  });

  it('keeps local requests immediate regardless of the authentication provider', () => {
    environment.activitiesDataSource = 'local';
    environment.firebaseLoginEnabled = true;
    currentSession = {
      kind: 'authenticated', accessToken: 'app-token', expiresAt: '2099-07-29T12:00:00Z', sessionId: 'real-session',
      profile: {
        id: 'real-user',
        name: 'Real User',
        email: 'real@example.com',
        initials: 'RU'
      }
    };

    const service = TestBed.inject(RouteDelayService);

    expect(service.resolveDelayMs('/auth/me')).toBe(0);
  });

  it('resolves a route before either a fragment or query and cancels its timeout on early settlement', async () => {
    vi.useFakeTimers();
    const service = TestBed.inject(RouteDelayService);
    const route = 'media/audio/#recorder?next=/media/images/import';
    expect(service.resolveRequestTimeoutMs(route)).toBe(20000);
    expect(service.resolveRequestTimeoutMs('?next=/media/audio')).toBe(ROUTE_CONFIG.defaultRequestTimeoutMs);
    const before = vi.getTimerCount();
    await expect(service.withRequestTimeout(route, Promise.resolve('uploaded'))).resolves.toBe('uploaded');
    expect(vi.getTimerCount()).toBe(before);
    const failure = new Error('Rejected');
    await expect(service.withRequestTimeout(route, Promise.reject(failure))).rejects.toBe(failure);
    expect(vi.getTimerCount()).toBe(before);
  });
});
