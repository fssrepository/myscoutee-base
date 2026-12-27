import { DEFAULT_DEPLOYMENT_CONFIGURATION } from '../../../contracts/platform/deployment-configuration.interface';
import { SeedOperatorConfigurationBuilder } from '../../../local/seed/builders/operator/operator-configuration-seed.builder';
import { operatorDraft } from '../../../../ui/context/stores/operator/operator-settings';
import {describe,it,expect,vi,beforeEach,afterEach} from 'vitest';
import { HttpClient, HttpErrorResponse, HttpHeaders } from '@platform/http';
import { TestBed } from '@platform/testing';
import { of, throwError } from 'rxjs';

import { I18nService } from '../../../base/services/localization/i18n.service';
import { RouteDelayService } from '../../../base/services/platform/route-delay.service';
import { SessionService } from '../../../base/services/accounts/session.service';
import { HttpOperatorDeploymentService } from './operator-deployment.service';

describe('HttpOperatorDeploymentService', () => {
  const get = vi.fn();
  const post = vi.fn();
  const put = vi.fn();
  const withRequestTimeout = vi.fn();
  let currentSession: unknown;

  beforeEach(() => {
    get.mockReset();
    post.mockReset();
    put.mockReset();
    withRequestTimeout
      .mockReset()
      .mockImplementation((_route: string, task: Promise<unknown>) => task);
    currentSession = {
      kind: 'demo',
      userId: ' operator-demo-dev '
    };
    TestBed.configureTestingModule({
      providers: [
        HttpOperatorDeploymentService,
        { provide: HttpClient, useValue: { get, post, put } },
        {
          provide: SessionService,
          useValue: {
            currentSession: () => currentSession
          }
        },
        {
          provide: I18nService,
          useValue: {
            currentLanguage: () => 'en'
          }
        },
        { provide: RouteDelayService, useValue: { withRequestTimeout } }
      ]
    });
  });

  afterEach(() => {
    TestBed.resetTestingModule();
  });

it.each([
    [409, 'operator.update.error.check'],
    [412, 'operator.update.error.metadata'],
    [428, 'operator.update.error.key'],
    [502, 'operator.update.error.check']
  ])('keeps update discovery HTTP %s diagnostics out of the UI', async (status, key) => {
    get.mockImplementation((url: string) => {
      if (url === '/api/operator/updates') {
        return of({ enabled: true, currentVersion: '1.0.0', latestJob: null });
      }
      if (url === '/api/operator/updates/releases') {
        return throwError(() => new HttpErrorResponse({
          status: Number(status),
          statusText: 'OK',
          url: 'https://localhost/api/operator/updates/releases',
          error: { detail: 'Internal Registry diagnostic with sensitive configuration' }
        }));
      }
      throw new Error(`Unexpected GET ${url}`);
    });

    await expect(TestBed.inject(HttpOperatorDeploymentService).loadDeploymentUpdate())
      .rejects.toThrow(String(key));
    expect(post).not.toHaveBeenCalled();
  });
it('approves a verified update and streams Java status/events into update progress', async () => {
    const announcementPage = remoteAnnouncementPage();
    const checking = remoteUpdateJob('CHECKING', 5, '1.0.0');
    const downloading = remoteUpdateJob('DOWNLOADING', 35, '1.0.0');
    const completed = remoteUpdateJob('COMPLETED', 100, '1.2.3');
    post.mockReturnValue(of(checking));
    get.mockImplementation((url: string) => {
      if (url === '/api/operator/updates') {
        return of({
          enabled: true,
          currentVersion: '1.0.0',
          latestJob: null
        });
      }
      if (url === '/api/operator/updates/releases') {
        return of({ checkedAt: announcementPage.snapshot.asOf, items: announcementPage.items });
      }
      if (url === '/api/operator/updates/jobs/update_job_1') {
        return of(downloading);
      }
      if (url === '/api/operator/updates/jobs/update_job_1/events') {
        return of({
          items: [
            { sequence: 1, status: downloading },
            { sequence: 2, status: completed }
          ],
          nextAfter: 2,
          terminal: true
        });
      }
      throw new Error(`Unexpected GET ${url}`);
    });
    const progress = vi.fn();
    const service = TestBed.inject(HttpOperatorDeploymentService);

    const available = await service.loadDeploymentUpdate();
    const result = await service.applyDeploymentUpdate(progress);

    expect(available).toEqual(expect.objectContaining({
      currentVersion: '1.0.0',
      availableVersion: '1.2.3',
      updateAvailable: true,
      progress: expect.objectContaining({ phase: 'IDLE' })
    }));
    expect(post).toHaveBeenCalledWith(
      '/api/operator/updates',
      { announcementId: 'ann_update_1' },
      expect.objectContaining({ headers: expect.any(HttpHeaders) })
    );
    expect(result).toEqual(expect.objectContaining({
      currentVersion: '1.2.3',
      availableVersion: '1.2.3',
      updateAvailable: false,
      lastUpdatedAt: '2026-07-28T18:40:00.000Z',
      progress: expect.objectContaining({
        phase: 'COMPLETED',
        percent: 100,
        bytesDownloaded: 12_345,
        bytesTotal: 12_345
      })
    }));
    expect(progress.mock.calls.map(call => call[0].phase)).toEqual([
      'CHECKING',
      'DOWNLOADING',
      'DOWNLOADING',
      'COMPLETED'
    ]);
    const eventCall = get.mock.calls.find(
      (call: unknown[]) => call[0] === '/api/operator/updates/jobs/update_job_1/events'
    ) as [string, { params: { get(name: string): string | null } }];
    expect(eventCall[1].params.get('after')).toBe('0');
    expect(eventCall[1].params.get('limit')).toBe('100');
    expect(withRequestTimeout.mock.calls.map(call => call[0])).toEqual([
      '/operator/updates',
      '/operator/updates/releases',
      '/operator/updates',
      '/operator/updates/jobs/update_job_1',
      '/operator/updates/jobs/update_job_1/events'
    ]);
  });
it('follows host progress through an API outage with one approval and no reload', async () => {
    const token = 'b'.repeat(64);
    const checking = { ...remoteUpdateJob('CHECKING', 5, '1.0.0'), monitorToken: token };
    const statuses = [remoteUpdateJob('LOADING_IMAGES', 87, '1.0.0'), remoteUpdateJob('PREPARING_DATA', 93, '1.2.3'), remoteUpdateJob('WAITING_FOR_HEALTH', 96, '1.2.3'), remoteUpdateJob('COMPLETED', 100, '1.2.3')];
    const page = remoteAnnouncementPage();
    post.mockReturnValue(of(checking));
    get.mockImplementation((url: string, options: { headers?: HttpHeaders }) => {
      if (url === '/api/operator/updates') return of({ enabled: true, currentVersion: '1.0.0', latestJob: null });
      if (url === '/api/operator/updates/releases') return of({ checkedAt: page.snapshot.asOf, items: page.items });
      if (url === '/operator-update-status/update_job_1') {
        expect(options.headers?.get('Authorization')).toBe(`UpdateMonitor ${token}`);
        return of(statuses.shift());
      }
      throw new Error(`Application API is offline: ${url}`);
    });
    const service = TestBed.inject(HttpOperatorDeploymentService);
    vi.spyOn(service as any, 'waitForUpdatePoll').mockResolvedValue(undefined);
    await service.loadDeploymentUpdate();
    const progress = vi.fn();
    const result = await service.applyDeploymentUpdate(progress);
    expect(result.progress.phase).toBe('COMPLETED');
    expect(result.progress.percent).toBe(100);
    expect(result.updateAvailable).toBe(false);
    expect(progress.mock.calls.map(call => call[0].phase)).toEqual(expect.arrayContaining(['LOADING_IMAGES', 'PREPARING_DATA', 'WAITING_FOR_HEALTH', 'COMPLETED']));
    expect(post).toHaveBeenCalledTimes(1);
    expect(get.mock.calls.filter(call => String(call[0]).includes('/jobs/'))).toHaveLength(0);
  });
it('keeps the retained rollback action after an installer failure received from the host reader', async () => {
    const point = {jobId:'update_job_1', fromVersion:'1.2.3', targetVersion:'1.0.0', artifactSha256:'sha256:'+'a'.repeat(64)};
    const page = remoteAnnouncementPage();
    post.mockReturnValue(of({...remoteUpdateJob('CHECKING',5,'1.0.0'),monitorToken:'b'.repeat(64)}));
    get.mockImplementation((url: string) => {
      if (url === '/api/operator/updates') return of({enabled:true,currentVersion:'1.0.0',latestJob:null});
      if (url === '/api/operator/updates/releases') return of({checkedAt:page.snapshot.asOf,items:page.items});
      if (url === '/operator-update-status/update_job_1') return of({...remoteUpdateJob('RECOVERY_REQUIRED',96,'1.2.3'),rollback:point});
      throw new Error(`Application API is offline: ${url}`);
    });
    const service = TestBed.inject(HttpOperatorDeploymentService);
    await service.loadDeploymentUpdate();
    const result = await service.applyDeploymentUpdate();
    expect(result.progress.phase).toBe('FAILED');
    expect(result.rollback).toEqual(point);
    expect(post).toHaveBeenCalledTimes(1);
  });
it('offers the newest release even when an older update job is already completed', async () => {
    get.mockImplementation((url: string) => {
      if (url === '/api/operator/updates') return of({ enabled: true, currentVersion: '1.0.0',
        latestJob: { ...remoteUpdateJob('COMPLETED', 100, '1.0.0'), targetVersion: '1.0.0' } });
      if (url === '/api/operator/updates/releases') return of({ checkedAt: '2026-09-16', items: remoteAnnouncementPage().items });
      throw new Error(`Unexpected GET ${url}`);
    });
    const result = await TestBed.inject(HttpOperatorDeploymentService).loadDeploymentUpdate();
    expect(result.currentVersion).toBe('1.0.0');
    expect(result.availableVersion).toBe('1.2.3');
    expect(result.updateAvailable).toBe(true);
    expect(post).not.toHaveBeenCalled();
  });
it('rolls back the retained package through one explicit approval and durable job', async () => {
    const announcement = remoteAnnouncementPage().items[0]!;
    const previousJob = 'upd_12345678901234567890123456789012';
    const completed = remoteUpdateJob('COMPLETED', 100, '1.2.3');
    post.mockReturnValue(of(completed));
    get.mockImplementation((url: string) => {
      if (url === '/api/operator/updates') return of({
        enabled: true, currentVersion: '1.3.0', latestJob: null,
        rollback: { jobId: previousJob, fromVersion: '1.3.0', targetVersion: '1.2.3',
          artifactSha256: announcement.updateManifest!.artifactSha256 }
      });
      if (url === '/api/operator/updates/releases') return of({ checkedAt: '2026-09-16', items: [announcement] });
      if (url === '/api/operator/updates/releases/1.2.3') return of(announcement);
      if (url === '/api/operator/updates/jobs/update_job_1') return of(completed);
      throw new Error(`Unexpected GET ${url}`);
    });
    const service = TestBed.inject(HttpOperatorDeploymentService);
    expect((await service.loadDeploymentUpdate()).rollback?.jobId).toBe(previousJob);
    const result = await service.rollbackDeploymentUpdate();
    expect(result.progress.phase).toBe('COMPLETED');
    expect(result.rollback).toBeNull();
    expect(post).toHaveBeenCalledTimes(1);
    expect(post.mock.calls[0]?.[0]).toBe(`/api/operator/updates/jobs/${previousJob}/rollback`);
  });
it.each([0, 502, 503, 504])('keeps following the same accepted update across HTTP %s restart gaps', async status => {
    const announcementPage = remoteAnnouncementPage();
    const installing = remoteUpdateJob('INSTALLING', 85, '1.0.0');
    const completed = remoteUpdateJob('COMPLETED', 100, '1.2.3');
    let reads = 0;
    post.mockReturnValue(of(installing));
    get.mockImplementation((url: string) => {
      if (url === '/api/operator/updates') {
        return of({ enabled: true, currentVersion: '1.0.0', latestJob: null });
      }
      if (url === '/api/operator/updates/releases') {
        return of({ checkedAt: announcementPage.snapshot.asOf, items: announcementPage.items });
      }
      if (url === '/api/operator/updates/jobs/update_job_1') {
        return of(installing);
      }
      if (url.endsWith('/events')) {
        reads++;
        return reads === 1
          ? of({ items: [{ sequence: 1, status: installing }], nextAfter: 1, terminal: false })
          : reads === 2
            ? throwError(() => new HttpErrorResponse({ status, url, statusText: 'Restarting' }))
            : of({ items: [{ sequence: 2, status: completed }], nextAfter: 2, terminal: true });
      }
      throw new Error(`Unexpected GET ${url}`);
    });
    const service = TestBed.inject(HttpOperatorDeploymentService);
    const wait = vi.spyOn(service as unknown as { waitForUpdatePoll(): Promise<void> }, 'waitForUpdatePoll')
      .mockResolvedValue(undefined);
    try {
      await service.loadDeploymentUpdate();
      const progress = vi.fn();
      const result = await service.applyDeploymentUpdate(progress);
      expect(result.progress.phase).toBe('COMPLETED');
      expect(post).toHaveBeenCalledTimes(1);
      expect(progress.mock.calls.some(call => call[0].phase === 'FAILED')).toBe(false);
      expect(get.mock.calls.filter(call => call[0].endsWith('/events'))
        .map(call => call[1].params.get('after'))).toEqual(['0', '1', '1']);
    } finally {
      wait.mockRestore();
    }
  });
it.each([401, 403, 404])('reports an i18n error without retrying permanent update-read HTTP %s', async status => {
    const announcementPage = remoteAnnouncementPage();
    post.mockReturnValue(of(remoteUpdateJob('INSTALLING', 85, '1.0.0')));
    get.mockImplementation((url: string) => {
      if (url === '/api/operator/updates') {
        return of({ enabled: true, currentVersion: '1.0.0', latestJob: null });
      }
      if (url === '/api/operator/updates/releases') {
        return of({ checkedAt: announcementPage.snapshot.asOf, items: announcementPage.items });
      }
      return throwError(() => new HttpErrorResponse({ status, url, statusText: 'Internal diagnostic' }));
    });
    const service = TestBed.inject(HttpOperatorDeploymentService);
    await service.loadDeploymentUpdate();
    await expect(service.applyDeploymentUpdate()).rejects.toThrow('operator.update.error.status');
    expect(post).toHaveBeenCalledTimes(1);
    expect(get.mock.calls.filter(call => call[0].includes('/jobs/'))).toHaveLength(1);
  });
it('reconnects to the durable latest update job and maps recovery-required as terminal failure', async () => {
    const recoveryRequired = remoteUpdateJob(
      'RECOVERY_REQUIRED',
      72,
      '1.0.0'
    );
    get.mockImplementation((url: string) => {
      if (url === '/api/operator/updates') {
        return of({
          enabled: true,
          currentVersion: '1.0.0',
          latestJob: recoveryRequired
        });
      }
      if (url === '/api/operator/updates/releases') {
        return of(remoteAnnouncementPage());
      }
      throw new Error(`Unexpected GET ${url}`);
    });

    const update = await TestBed.inject(HttpOperatorDeploymentService)
      .loadDeploymentUpdate();

    expect(update.currentVersion).toBe('1.0.0');
    expect(update.progress).toEqual(expect.objectContaining({
      phase: 'FAILED',
      percent: 72,
      message: 'operator.update.error.recovery.required'
    }));
    expect(get.mock.calls.map((call: unknown[]) => call[0])).toEqual([
      '/api/operator/updates',
      '/api/operator/updates/releases'
    ]);
  });

  const tls = {
    enabled: true, mode: 'AUTOMATIC' as const, domain: 'demo.example.org', contactEmail: 'info@example.org',
    autoRenew: true, certificate: '', privateKey: ''
  };
  it('sends and retrieves configuration via the selected session and rejects empty deployment responses', async () => {
    const service = TestBed.inject(HttpOperatorDeploymentService);
    const configuration = SeedOperatorConfigurationBuilder.build(DEFAULT_DEPLOYMENT_CONFIGURATION).configuration;
    get.mockReturnValueOnce(of(configuration)).mockReturnValueOnce(of(tls)).mockReturnValueOnce(of(null));
    put.mockReturnValueOnce(of(configuration));
    post.mockReturnValueOnce(of(configuration));
    const loaded = await service.loadConfiguration();
    expect(get.mock.calls[0][0]).toBe('/api/operator/configuration');
    expect(get.mock.calls[0][1].headers.get('X-Demo-User-Id')).toBe('operator-demo-dev');
    currentSession = { kind: 'authenticated' };
    const draft = operatorDraft(loaded);
    expect(await service.saveConfiguration(draft)).toEqual(configuration);
    expect(put).toHaveBeenCalledWith('/api/operator/configuration', draft, {});
    expect(await service.activateFirebase()).toEqual(configuration);
    expect(post).toHaveBeenCalledWith('/api/operator/configuration/firebase/activate', null, {});
    expect(await service.loadTlsConfiguration()).toEqual(tls);
    expect(get).toHaveBeenLastCalledWith('/api/operator/configuration/tls', {});
    await expect(service.loadConfiguration()).rejects.toThrow('operator.registration.error.response.unavailable');
    expect(withRequestTimeout).toHaveBeenCalledWith('/operator/configuration', expect.any(Promise), 'operator.request.timeout');
  });

  it('keeps browser verification data specific to messaging tests and rejects oversized values before submission', async () => {
    const service = TestBed.inject(HttpOperatorDeploymentService);
    const request = { destinationToken: ' device ', browserReadinessToken: ' ready ',
      browserConfigurationRevision: 0, browserAppId: ' app ', kind: 'FIREBASE_MESSAGING' as const };
    post.mockReturnValue(of({ success: true }));
    await service.testConfiguration(request);
    expect(post).toHaveBeenCalledWith('/api/operator/configuration/tests', {
      kind: request.kind, destinationToken: 'device', browserReadinessToken: 'ready',
      browserAppId: 'app', browserConfigurationRevision: 0
    }, expect.anything());
    await service.testConfiguration({ ...request, kind: 'FIREBASE_AUTHENTICATION' });
    expect(post.mock.calls[1][1]).toEqual({ kind: 'FIREBASE_AUTHENTICATION' });
    await service.testConfiguration({ kind: request.kind, browserConfigurationRevision: -1 });
    expect(post.mock.calls[2][1]).toEqual({ kind: request.kind });
    await expect(service.testConfiguration({ ...request, destinationToken: 'x'.repeat(4097) }))
      .rejects.toThrow('operator.configuration.test.messaging.destination.too.long');
    for (const patch of [{ browserReadinessToken: 'x'.repeat(4097) }, { browserAppId: 'x'.repeat(257) }]) {
      await expect(service.testConfiguration({ ...request, ...patch })).rejects.toThrow('operator.configuration.test.failed');
    }
    expect(post).toHaveBeenCalledTimes(3);
  });

  it('continues reading the same TLS job through the ingress restart without resubmitting its configuration', async () => {
    vi.useFakeTimers();
    try {
      const job = { jobId: 'tls/setup', phase: 'PENDING' };
      put.mockReturnValueOnce(of(job));
      get.mockReturnValueOnce(throwError(() => new Error('Temporary outage')))
        .mockReturnValueOnce(of({ ...job, phase: 'COMPLETED', percent: 100 }));
      const task = TestBed.inject(HttpOperatorDeploymentService).saveTlsConfiguration(tls);
      await vi.advanceTimersByTimeAsync(749);
      expect(get).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(751);
      expect(await task).toMatchObject({ phase: 'COMPLETED', percent: 100 });
      expect(put).toHaveBeenCalledExactlyOnceWith('/api/operator/configuration/tls', tls, expect.anything());
      expect(get.mock.calls.map(call => call[0])).toEqual(Array(2).fill('/api/operator/configuration/tls/jobs/tls%2Fsetup'));
    } finally { vi.useRealTimers(); }
  });

  it('returns a failed or rejected TLS job as an operator error and bounds polling for a stuck job', async () => {
    const request = { kind: 'DOMAIN' as const, configuration: tls };
    const service = TestBed.inject(HttpOperatorDeploymentService);
    post.mockReturnValueOnce(of({ phase: 'FAILED', message: 'validation.failed' }))
      .mockReturnValueOnce(of({ phase: 'REJECTED' })).mockReturnValueOnce(of({ phase: 'PENDING', jobId: '1' }));
    await expect(service.testTlsConfiguration(request)).rejects.toThrow('validation.failed');
    await expect(service.testTlsConfiguration(request)).rejects.toThrow('operator.configuration.tls.test.failed');
    expect(post).toHaveBeenCalledWith('/api/operator/configuration/tls/tests', request, expect.anything());
    expect(get).not.toHaveBeenCalled();
    get.mockReturnValue(of({ jobId: '1', phase: 'PENDING' }));
    vi.useFakeTimers();
    try {
      const failed = expect(service.testTlsConfiguration(request)).rejects.toThrow('operator.request.timeout');
      await vi.advanceTimersByTimeAsync(240 * 750);
      await failed;
      expect(get).toHaveBeenCalledTimes(240);
    } finally { vi.useRealTimers(); }
  });

  it('does not open a job when update execution is disabled or no release was announced', async () => {
    const service = TestBed.inject(HttpOperatorDeploymentService);
    get.mockReturnValueOnce(of({ enabled: false })).mockReturnValueOnce(of({ items: [] }))
      .mockReturnValueOnce(of({ enabled: false })).mockReturnValueOnce(of(remoteAnnouncementPage()));
    await expect(service.applyDeploymentUpdate()).rejects.toThrow('operator.update.error.unavailable');
    await expect(service.applyDeploymentUpdate()).rejects.toThrow('operator.update.error.unavailable');
    await expect(service.rollbackDeploymentUpdate()).rejects.toThrow('operator.update.error.rollback.unavailable');
    expect(post).not.toHaveBeenCalled();
  });

  it('keeps release discovery, approval, bad monitoring responses and status errors distinct', async () => {
    const service = TestBed.inject(HttpOperatorDeploymentService);
    get.mockReturnValueOnce(throwError(() => new Error('offline')))
      .mockReturnValueOnce(of({ enabled: true, currentVersion: '1.0.0' }))
      .mockReturnValueOnce(throwError(() => new Error('unavailable')))
      .mockReturnValueOnce(of({ enabled: true, currentVersion: '1.0.0' }))
      .mockReturnValueOnce(of(remoteAnnouncementPage()));
    await expect(service.loadDeploymentUpdate()).rejects.toThrow('operator.update.error.check');
    await expect(service.loadDeploymentUpdate()).rejects.toThrow('operator.update.error.check');
    post.mockReturnValueOnce(throwError(() => new Error('unavailable')))
      .mockReturnValueOnce(of({ monitorToken: 'invalid' }))
      .mockReturnValueOnce(of({ jobId: ' ' }));
    await expect(service.applyDeploymentUpdate()).rejects.toThrow('operator.update.error.start');
    await expect(service.applyDeploymentUpdate()).rejects.toThrow('operator.update.error.response');
    await expect(service.applyDeploymentUpdate()).rejects.toThrow('operator.update.error.status');
    expect(get).toHaveBeenCalledTimes(5);
  });

  it('never applies another job’s host status to the accepted installation', async () => {
    const service = TestBed.inject(HttpOperatorDeploymentService);
    const checking = remoteUpdateJob('CHECKING', 3, '1.0.0');
    post.mockReturnValueOnce(of({ ...checking, monitorToken: 'c'.repeat(64) }));
    get.mockReturnValueOnce(of({ enabled: true, currentVersion: '1.0.0' }))
      .mockReturnValueOnce(of(remoteAnnouncementPage()))
      .mockReturnValueOnce(of({ ...remoteUpdateJob('COMPLETED', 100, '1.2.3'), jobId: 'old_job' }));
    const progress = vi.fn();
    await expect(service.applyDeploymentUpdate(progress)).rejects.toThrow('operator.update.error.status');
    expect(progress).toHaveBeenLastCalledWith(expect.objectContaining({ phase: 'CHECKING', percent: 3 }));
    expect(get).toHaveBeenCalledTimes(3);
    expect(post).toHaveBeenCalledOnce();
  });

  it('stops before requesting events when the initial status loses its job identifier', async () => {
    const service = TestBed.inject(HttpOperatorDeploymentService);
    const checking = remoteUpdateJob('CHECKING', 1, '1.0.0');
    post.mockReturnValueOnce(of(checking));
    get.mockReturnValueOnce(of({ enabled: true, currentVersion: '1.0.0' }))
      .mockReturnValueOnce(of(remoteAnnouncementPage()))
      .mockReturnValueOnce(of({ ...checking, jobId: ' ' }));
    await expect(service.applyDeploymentUpdate()).rejects.toThrow('operator.update.error.status');
    expect(get).toHaveBeenCalledTimes(3);
    expect(post).toHaveBeenCalledOnce();
  });

  it('keeps the approved deployment version through sparse job updates and reports rejection as a failure', async () => {
    const service = TestBed.inject(HttpOperatorDeploymentService);
    const checking = remoteUpdateJob('CHECKING', 1, '1.0.0');
    const rejected = remoteUpdateJob('REJECTED', 5, '');
    post.mockReturnValueOnce(of(checking));
    get.mockReturnValueOnce(of({ enabled: true, currentVersion: '1.0.0' }))
      .mockReturnValueOnce(of(remoteAnnouncementPage()))
      .mockReturnValueOnce(of({ ...checking, currentVersion: '' }))
      .mockReturnValueOnce(of({ items: [{ sequence: 1, status: rejected }], terminal: true }));
    const result = await service.applyDeploymentUpdate();
    expect(result).toMatchObject({
      currentVersion: '1.0.0', lastUpdatedAt: null,
      progress: { phase: 'FAILED', message: 'operator.update.error.failed', percent: 5 }
    });
    expect(post).toHaveBeenCalledOnce();
  });

  it('shows retained job progress when release discovery has no current manifest', async () => {
    const service = TestBed.inject(HttpOperatorDeploymentService);
    const job = { ...remoteUpdateJob('INSTALLING', 75, '1.0.0'), updatedAt: '' };
    get.mockReturnValueOnce(of({ enabled: true, currentVersion: '1.0.0', latestJob: job }))
      .mockReturnValueOnce(of({ items: [] }))
      .mockReturnValueOnce(of({ enabled: true, latestJob: { ...job, phase: 'COMPLETED', percent: 100 } }))
      .mockReturnValueOnce(of({ items: [] }));
    await expect(service.loadDeploymentUpdate()).resolves.toMatchObject({
      availableVersion: job.targetVersion, updateAvailable: false, lastCheckedAt: null,
      progress: { phase: 'INSTALLING', bytesTotal: 0, bytesDownloaded: 0, updatedAt: null }
    });
    await expect(service.loadDeploymentUpdate()).resolves.toMatchObject({
      availableVersion: job.targetVersion, lastUpdatedAt: null, progress: { phase: 'COMPLETED', updatedAt: null }
    });
    expect(post).not.toHaveBeenCalled();
  });

  it('rejects a missing or mismatched retained rollback package without submitting approval', async () => {
    const service = TestBed.inject(HttpOperatorDeploymentService);
    const rollback = { jobId: 'job', fromVersion: '2', targetVersion: '1.2.3', artifactSha256: 'mismatch' };
    get.mockReturnValueOnce(of({ enabled: true, currentVersion: '2', rollback }))
      .mockReturnValueOnce(of(remoteAnnouncementPage()))
      .mockReturnValueOnce(throwError(() => new Error('unavailable')))
      .mockReturnValueOnce(of(remoteAnnouncementPage().items[0]));
    await service.loadDeploymentUpdate();
    for (let i = 0; i < 2; i++) {
      await expect(service.rollbackDeploymentUpdate()).rejects.toThrow('operator.update.error.rollback.unavailable');
    }
    expect(post).not.toHaveBeenCalled();
  });

  it('recovers after the first status read fails, ignores repeated events and translates deployment phases in sequence', async () => {
    const service = TestBed.inject(HttpOperatorDeploymentService);
    const phases = ['NEW_PHASE', 'STAGING', 'VERIFYING', 'BACKING_UP', 'AWAITING_HOST', 'RESTARTING', 'CONFIGURING_PACKAGE',
      'VERIFYING_IMAGES', 'STARTING_SERVICES', 'SWITCHING_INGRESS', 'COMPLETED'];
    const events = phases.map((phase, index) => ({ sequence: index + 1, status: remoteUpdateJob(phase, 20 + index, '1.0.0') }));
    events.splice(2, 0, { sequence: 2, status: remoteUpdateJob('FAILED', 20, '1.0.0') });
    get.mockReturnValueOnce(of({ enabled: true, currentVersion: '1.0.0' }))
      .mockReturnValueOnce(of(remoteAnnouncementPage()))
      .mockReturnValueOnce(throwError(() => new Error('operator.request.timeout')))
      .mockReturnValueOnce(of({ items: events, terminal: true }));
    post.mockReturnValueOnce(of(remoteUpdateJob('CHECKING', 0, '1.0.0')));
    const seen: string[] = [];
    const result = await service.applyDeploymentUpdate(progress => { seen.push(progress.phase); });
    expect(seen.slice(2)).toEqual(['CHECKING', 'VERIFYING', 'VERIFYING', 'INSTALLING', 'INSTALLING', 'INSTALLING',
      'CONFIGURING_PACKAGE', 'VERIFYING_IMAGES', 'STARTING_SERVICES', 'SWITCHING_INGRESS', 'COMPLETED']);
    expect(result.progress.phase).toBe('COMPLETED');
    expect(post).toHaveBeenCalledOnce();
  });

  it('reports a failed installation on reconnect while keeping the newer release available for retry', async () => {
    const latestJob = { ...remoteUpdateJob('FAILED', 79, '1.0.0'), targetVersion: '1.1.0' };
    get.mockReturnValueOnce(of({ enabled: true, currentVersion: '1.0.0', latestJob }))
      .mockReturnValueOnce(of(remoteAnnouncementPage()));
    const update = await TestBed.inject(HttpOperatorDeploymentService).loadDeploymentUpdate();
    expect(update).toMatchObject({
      currentVersion: '1.0.0', availableVersion: '1.2.3', updateAvailable: true, lastUpdatedAt: null,
      progress: { phase: 'FAILED', message: 'operator.update.error.failed', percent: 79 }
    });
    expect(post).not.toHaveBeenCalled();
  });

  it('uses the reported deployment version and checking state for an older job without phase metadata', async () => {
    get.mockReturnValueOnce(of({ enabled: true, currentVersion: ' 1.2 ', latestJob: {
      jobId: 'legacy', currentVersion: '1.1', targetVersion: '1.3'
    } })).mockReturnValueOnce(of({ items: [] }));
    const result = await TestBed.inject(HttpOperatorDeploymentService).loadDeploymentUpdate();
    expect(result).toMatchObject({ currentVersion: '1.2', availableVersion: '1.3', progress: { phase: 'CHECKING' } });
  });
});
function remoteAnnouncementPage() {
  return {
    snapshot: {
      asOf: '2026-07-28T18:30:00.000Z',
      throughSequence: 1,
      createdAt: '2026-07-28T18:30:00.000Z'
    },
    items: [
      {
        sequence: 1,
        announcementId: 'ann_update_1',
        kind: 'UPDATE',
        severity: 'NOTICE',
        publishedAt: '2026-07-28T18:00:00.000Z',
        expiresAt: null,
        titleKey: null,
        bodyKey: null,
        localizations: [
          {
            locale: 'en',
            title: 'MyScoutee 1.2.3 is available',
            body: 'Install the verified stable release.'
          }
        ],
        links: [
          {
            relation: 'release-notes',
            url: 'https://downloads.example.test/releases/1.2.3'
          }
        ],
        updateManifest: {
          manifestVersion: '1',
          releaseVersion: '1.2.3',
          channel: 'stable',
          publishedAt: '2026-07-28T18:00:00.000Z',
          minimumCompatibleVersion: '1.0.0',
          maximumCompatibleVersion: '2.0.0',
          artifactUrl: 'https://downloads.example.test/myscoutee_1.2.3_amd64.deb',
          artifactSizeBytes: 12_345,
          artifactSha256: 'sha256:cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc',
          packageSigningKeyId: 'pkey_86dfce4288ce436029e7236ac60b0604',
          packageSignature: 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA==',
          releaseNotesUrl: 'https://downloads.example.test/releases/1.2.3',
          backupRequired: true,
          expectedDowntimeSeconds: 90,
          status: 'AVAILABLE',
          supersedesVersion: null,
          supersededByVersion: null,
          revocationReason: null,
          packageSigningKeyConfigured: true,
          packageSigningKeyMatches: true,
          packageSignatureVerified: true
        },
        updateManifestHash: 'sha256:manifest',
        announcementHash: 'sha256:announcement'
      }
    ],
    nextCursor: null
  };
}
function remoteUpdateJob(phase: string, percent: number, currentVersion: string) {
  return {
    schemaVersion: 1,
    jobId: 'update_job_1',
    phase,
    percent,
    message: null,
    updatedAt: phase === 'COMPLETED'
      ? '2026-07-28T18:40:00.000Z'
      : '2026-07-28T18:35:00.000Z',
    requestedAt: '2026-07-28T18:34:00.000Z',
    requestedBy: 'operator-real',
    manifestHash: 'sha256:manifest',
    currentVersion,
    targetVersion: '1.2.3',
    channel: 'stable',
    artifactSha256: 'sha256:cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc',
    backupPath: phase === 'COMPLETED' ? '/var/backups/myscoutee/update_job_1' : null
  };
}
