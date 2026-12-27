import { signal } from '@angular/core';
import { By } from '@angular/platform-browser';
import { OverlayNavigationStore, PopupComponent, provideUiTranslations } from '@fssrepository/myscoutee-components';
import { ExplanationGuideService } from '@common/app/shared/core/base/services/help/explanation-guide.service';
import { I18nService } from '@common/app/shared/core/base/services/localization/i18n.service';
import { TestBed } from '@angular/core/testing';
import { ActivatedRoute, Router, convertToParamMap, provideRouter } from '@angular/router';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { IntegrationService } from '@common/app/shared/core/base/services/integrations/integration.service';
import { McpAuthorizationComponent } from './mcp-authorization.component';

describe('Authorization host behavior', () => {
  afterEach(() => TestBed.resetTestingModule());

  it('reports an incomplete authorization link without sending a consent decision', async () => {
    const mcpAuthorization = vi.fn().mockRejectedValue(new Error('Missing client'));
    const mcpConsent = vi.fn();
    const queryParamMap = convertToParamMap({ scope: 'mcp' });
    TestBed.configureTestingModule({ providers: [
      provideRouter([]),
      { provide: ActivatedRoute, useValue: { snapshot: { data: {}, queryParamMap } } },
      { provide: IntegrationService, useValue: { mcpAuthorization, mcpConsent } }
    ] });
    const authorization = TestBed.runInInjectionContext(() => new McpAuthorizationComponent());
    authorization.ngOnInit();
    await Promise.resolve();
    expect(mcpAuthorization).toHaveBeenCalledWith(expect.objectContaining({ clientId: '', redirectUri: '', scope: 'mcp' }));
    expect(authorization['model']().errorMessage).toBe('mcp.authorization.failed');
    await authorization['decide'](true);
    expect(mcpConsent).not.toHaveBeenCalled();
  });

  it.each([
    { data: { standaloneAuthorization: true }, home: '/home', inline: true },
    { data: { homePath: '/game' }, home: '/game', inline: false }
  ])('rejects duplicate parameters before loading and returns to $home on close', ({ data, home, inline }) => {
    const mcpAuthorization = vi.fn();
    const queryParamMap = convertToParamMap({ client_id: ['first', 'second'] });
    TestBed.configureTestingModule({ providers: [
      provideRouter([]),
      { provide: ActivatedRoute, useValue: { snapshot: { data, queryParamMap } } },
      { provide: IntegrationService, useValue: { mcpAuthorization } }
    ] });
    const navigateByUrl = vi.spyOn(TestBed.inject(Router), 'navigateByUrl').mockResolvedValue(true);
    const authorization = TestBed.runInInjectionContext(() => new McpAuthorizationComponent());
    authorization.ngOnInit();
    expect(mcpAuthorization).not.toHaveBeenCalled();
    expect(authorization['error']()).toBe('mcp.authorization.failed');
    const popup = authorization['model']();
    expect(popup.errorMessage).toBe(inline ? undefined : 'mcp.authorization.failed');
    popup.onClose?.(new Event('close'));
    expect(navigateByUrl).toHaveBeenCalledWith(home);
  });
});

describe('MCP consent interaction', () => {
  const request = {
    clientId: 'desk', redirectUri: 'https://desk.example.test/callback', resource: 'https://example.test/mcp', scope: 'mcp',
    responseType: 'code', codeChallenge: 'request-challenge', codeChallengeMethod: 'S256', state: 'ref&target'
  };
  const profile = { profileId: 'member', profileName: 'Alex', groupName: 'Sample group', clientName: 'Desktop app',
    redirectUri: request.redirectUri, accessMode: 'read' };

  afterEach(() => {
    TestBed.resetTestingModule();
    vi.unstubAllGlobals();
  });

  async function authorize(options: { blocked?: boolean; failed?: boolean; standalone?: boolean } = {}) {
    const queryParamMap = convertToParamMap({
      client_id: request.clientId, redirect_uri: request.redirectUri, scope: request.scope, state: request.state,
      response_type: request.responseType, resource: request.resource,
      code_challenge: request.codeChallenge, code_challenge_method: request.codeChallengeMethod
    });
    const data = { standaloneAuthorization: !!options.standalone };
    const api = {
      mcpAuthorization: vi.fn().mockResolvedValue(options.blocked ? { ...profile, accessMode: 'blocked', groupName: null } : profile),
      mcpConsent: vi.fn()
    };
    if (options.failed) api.mcpAuthorization.mockRejectedValueOnce(new Error('unavailable'));
    TestBed.configureTestingModule({ providers: [
      provideRouter([]), provideUiTranslations(I18nService),
      { provide: I18nService, useValue: { revision: signal(0), currentLanguage: () => 'en', translate: (key: string) => key } },
      { provide: ExplanationGuideService, useValue: {
        popupOpen: signal(false), launcherVisible: signal(false), registerContext: () => () => undefined,
        currentContextKey: () => 'profile.mcp-authorization'
      } },
      { provide: OverlayNavigationStore, useValue: { register: () => Symbol(), unregister: vi.fn() } },
      { provide: ActivatedRoute, useValue: { snapshot: { data, queryParamMap } } },
      { provide: IntegrationService, useValue: api }
    ] });
    const navigate = vi.spyOn(TestBed.inject(Router), 'navigateByUrl').mockResolvedValue(true);
    const fixture = TestBed.createComponent(McpAuthorizationComponent);
    const host = fixture.nativeElement as HTMLElement;
    const render = () => fixture.detectChanges();
    const popup = () => (fixture.debugElement.query(By.directive(PopupComponent)).componentInstance as PopupComponent).model!;
    const actions = () => host.querySelectorAll<HTMLButtonElement>('.authorization-actions button');
    render();
    expect(host.querySelector('.authorization-message')?.textContent).toContain('integration.loading');
    await fixture.whenStable();
    render();
    return { api, actions, popup, host, render, navigate };
  }

  it('displays the requesting client, profile, access and group, granting consent for the exact loaded profile', async () => {
    const { api, host, actions, popup, render } = await authorize();
    expect(api.mcpAuthorization).toHaveBeenCalledExactlyOnceWith(request);
    expect(host.querySelector('.authorization-client')?.textContent).toContain('Desktop app');
    expect(host.querySelector('.authorization-profile')?.textContent).toContain('Alex');
    expect(host.querySelector('.authorization-workspace')?.textContent).toContain('Sample group');
    expect(host.querySelector('[data-guide-field=mcp-authorize-access]')?.textContent).toContain('integration.access.read.description');
    let complete!: (value: { url: string }) => void;
    api.mcpConsent.mockReturnValueOnce(new Promise(resolve => { complete = resolve; }));
    const assign = vi.fn();
    vi.stubGlobal('location', { assign });
    actions()[1].click();
    render();
    expect(Array.from(actions(), button => button.disabled)).toEqual([true, true]);
    popup().onClose!(new Event('close'));
    expect(api.mcpConsent).toHaveBeenCalledExactlyOnceWith(request, true, 'member');
    const url = request.redirectUri + '?code=result&state=retained';
    complete({ url });
    await vi.waitFor(() => expect(assign).toHaveBeenCalledExactlyOnceWith(url));
  });

  it('prevents approval for a blocked client but still supports declining the request on close', async () => {
    const { api, host, actions, popup, render } = await authorize({ blocked: true });
    expect(host.querySelector('.authorization-workspace')?.textContent).toContain('mcp.base.profile');
    expect(actions()[1].disabled).toBe(true);
    actions()[1].click();
    expect(api.mcpConsent).not.toHaveBeenCalled();
    api.mcpConsent.mockRejectedValueOnce(new Error('offline'));
    popup().onClose!(new Event('close'));
    expect(api.mcpConsent).toHaveBeenCalledWith(request, false, 'member');
    await vi.waitFor(() => { render(); expect(popup().errorMessage).toBe('mcp.failed'); });
    expect(actions()[0].disabled).toBe(false);
    expect(actions()[1].disabled).toBe(true);
  });

  it.each([true, false])('places load failure in the correct surface for standalone=%s and closes without sending consent',
    async standalone => {
      const { api, host, actions, popup, navigate } = await authorize({ failed: true, standalone });
      expect(actions()).toHaveLength(0);
      if (standalone) expect(host.querySelector('.authorization-error')?.textContent).toBe('mcp.authorization.failed');
      else expect(popup().errorMessage).toBe('mcp.authorization.failed');
      popup().onClose!(new Event('close'));
      expect(navigate).toHaveBeenCalledWith('/home');
      expect(api.mcpConsent).not.toHaveBeenCalled();
    });
});
