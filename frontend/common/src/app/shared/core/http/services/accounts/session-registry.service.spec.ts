import { HttpBackend, HttpRequest, HttpResponse } from '@platform/http';
import { TestBed } from '@platform/testing';
import { of } from 'rxjs';
import { HttpSessionRegistryService } from './session-registry.service';

describe('Login and revocation request boundaries', () => {
  const submitted: HttpRequest<unknown>[] = [];
  let registry: HttpSessionRegistryService;
  beforeEach(() => {
    submitted.length = 0;
    TestBed.configureTestingModule({ providers: [{ provide: HttpBackend, useValue: {
      handle: (request: HttpRequest<unknown>) => {
        submitted.push(request);
        return of(new HttpResponse({ status: 200, body: { accepted: true } }));
      }
    } }] });
    registry = TestBed.inject(HttpSessionRegistryService);
  });
  afterEach(() => TestBed.resetTestingModule());

  it('scopes Firebase, password and demo logins to their own proof without carrying headers between them', async () => {
    const google = { attemptId: 'one', provider: 'google' };
    const password = { attemptId: 'two', provider: 'email', email: 'person@example.test', password: 'example' };
    const demo = { attemptId: 'three', provider: 'demo' };
    expect((await registry.registerLogin('firebase-session', 'credential', google)).accepted).toBe(true);
    expect((await registry.registerPasswordLogin('password-session', password)).accepted).toBe(true);
    expect((await registry.registerDemoLogin('demo-session', 'member', demo)).accepted).toBe(true);
    expect(submitted.map(request => request.body)).toEqual([google, password, demo]);
    expect(submitted.map(request => request.headers.get('X-App-Session-Id')))
      .toEqual(['firebase-session', 'password-session', 'demo-session']);
    for (const request of submitted) {
      expect(request.url).toMatch(/\/auth\/session\/login$/);
      expect(request.method).toBe('POST');
    }
    expect(submitted.map(request => request.headers.get('Authorization'))).toEqual(['Bearer credential', null, null]);
    expect(submitted.map(request => request.headers.get('X-Demo-User-Id'))).toEqual([null, null, 'member']);
    expect(submitted.map(request => request.headers.get('X-App-Session-Kind'))).toEqual([null, null, 'demo']);
  });

  it('revokes the explicit previous session even when login and logout belong to different accounts', async () => {
    await registry.revokeDemoSession('old-demo', 'demo-user');
    await registry.revokeSession('old-member', 'member', 'old-credential');
    expect(submitted.map(request => request.body)).toEqual([{ userId: 'demo-user' }, { userId: 'member' }]);
    for (const request of submitted) {
      expect(request.url).toMatch(/\/auth\/me\/logout$/);
      expect(request.method).toBe('POST');
    }
    expect(submitted.map(request => request.headers.get('X-App-Session-Id'))).toEqual(['old-demo', 'old-member']);
    expect(submitted.map(request => request.headers.get('Authorization'))).toEqual([null, 'Bearer old-credential']);
    expect(submitted.map(request => request.headers.get('X-Demo-User-Id'))).toEqual(['demo-user', null]);
  });
});
