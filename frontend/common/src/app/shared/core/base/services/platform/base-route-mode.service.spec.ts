import { TestBed } from '@platform/testing';

import { environment } from '../../../../../../environments/environment';
import { ROUTE_CONFIG } from '../../config';
import type { AppSession } from '../accounts/session.service';
import { SessionService } from '../accounts/session.service';
import {
  BaseRouteModeService
} from './base-route-mode.service';

class TestRouteModeService extends BaseRouteModeService {
  resolve(route: string): 'local' | 'http' {
    return this.resolveRouteService(route, 'local' as const, 'http' as const);
  }

  resolveWithMode(route: string, mode: 'local' | 'http' | null): 'local' | 'http' {
    return this.resolveRouteService(route, 'local' as const, 'http' as const, { mode });
  }
}

describe('BaseRouteModeService', () => {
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
    environment.activitiesDataSource = originalActivitiesDataSource;
    environment.firebaseLoginEnabled = originalFirebaseLoginEnabled;
    TestBed.resetTestingModule();
  });

  it('keeps demo-session traffic on HTTP routes when the app is built for HTTP', () => {
    environment.activitiesDataSource = 'http';
    environment.firebaseLoginEnabled = false;
    currentSession = { kind: 'demo', userId: 'demo-user' };

    const service = createService();

    expect(service.resolve('/privacy/active')).toBe('http');
    expect(service.resolve('/privacy/consents')).toBe('http');
  });

  it('selects the most specific deployment route before applying the default transport', () => {
    const service = createService();
    const previous = ROUTE_CONFIG.entries;
    environment.activitiesDataSource = 'local';
    ROUTE_CONFIG.entries = [
      { routePrefix: '/', mode: 'local' },
      { routePrefix: '/directory', http: true },
      { routePrefix: '/directory/drafts', mode: 'local' },
      { routePrefix: '/availability', mode: 'http' }
    ];
    try {
      expect(service.resolve('directory/people?active=true#top')).toBe('http');
      expect(service.resolve('/directory/drafts/123')).toBe('local');
      expect(service.resolve('/directory-extra')).toBe('local');
      expect(service.resolve('/availability/')).toBe('http');
      expect(service.resolveWithMode('/directory/drafts', 'http')).toBe('http');
      expect(service.resolveWithMode('/directory', 'local')).toBe('local');
    } finally { ROUTE_CONFIG.entries = previous; }
  });

  it('uses local storage only when the app is explicitly built for local data', () => {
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

    const service = createService();

    expect(service.resolve('/privacy/consents')).toBe('local');
  });

  it('uses requested local or HTTP mode when provided by the caller', () => {
    environment.activitiesDataSource = 'http';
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

    const service = createService();

    expect(service.resolveWithMode('/auth/me/experiences', 'local')).toBe('local');
    expect(service.resolveWithMode('/auth/me/experiences', 'http')).toBe('http');
  });
});

function createService(): TestRouteModeService {
  return TestBed.runInInjectionContext(() => new TestRouteModeService());
}
