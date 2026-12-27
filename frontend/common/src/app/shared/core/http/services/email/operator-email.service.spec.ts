import { HttpClient } from '@platform/http';
import { TestBed } from '@platform/testing';
import { of, throwError } from 'rxjs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { environment } from '../../../../../../environments/environment';
import type { OperatorEmailConfiguration, OperatorEmailSave } from '../../../contracts/email/operator-email.interface';
import { LocalOperatorEmailService } from '../../../local/source/services/email/operator-email.service';
import { HttpOperatorEmailService } from './operator-email.service';

describe('Operator email settings', () => {
  const request: OperatorEmailSave = {
    enabled: true, expectedRevision: 3, providerId: 'smtp', fromName: 'Support',
    fromEmail: 'support@example.com', credential: 'replacement', clearCredential: false
  };

  afterEach(() => TestBed.resetTestingModule());

  it('loads the configured endpoint, surfaces save conflicts and returns the new revision on retry', async () => {
    const current: OperatorEmailConfiguration = {
      enabled: false, revision: 3, providerId: 'smtp', fromName: '', fromEmail: '',
      credentialConfigured: false, availableProviders: [{ id: 'smtp', label: 'SMTP', icon: 'mail', palette: 'blue' }]
    };
    const updated = {
      ...current, revision: 5, enabled: true, credentialConfigured: true,
      fromName: request.fromName, fromEmail: request.fromEmail
    };
    const conflict = new Error('conflict');
    const get = vi.fn().mockReturnValue(of(current));
    const put = vi.fn().mockReturnValueOnce(throwError(() => conflict)).mockReturnValueOnce(of(updated));
    TestBed.configureTestingModule({ providers: [{ provide: HttpClient, useValue: { get, put } }] });
    const api = TestBed.inject(HttpOperatorEmailService);
    const endpoint = environment.apiBaseUrl + '/operator/email-configuration';
    await expect(api.load()).resolves.toEqual(current);
    expect(get).toHaveBeenCalledWith(endpoint);
    await expect(api.save(request)).rejects.toBe(conflict);
    expect(put).toHaveBeenNthCalledWith(1, endpoint, request);
    const retry = { ...request, expectedRevision: 4 };
    await expect(api.save(retry)).resolves.toEqual(updated);
    expect(put).toHaveBeenNthCalledWith(2, endpoint, retry);
  });

  it('keeps demo settings disabled after rejecting a request with provider credentials', async () => {
    const demo = new LocalOperatorEmailService();
    const original = await demo.load();
    expect(original).toMatchObject({ enabled: false, revision: 0, credentialConfigured: false, availableProviders: [] });
    await expect(demo.save(request)).rejects.toThrow('operator.email.backendRequired');
    await expect(demo.load()).resolves.toEqual(original);
  });
});
