import { OverlayNavigationStore, UI_BRANDING, provideUiTranslations } from '@fssrepository/myscoutee-components';
import { OperatorHomeComponent, deploymentActions } from '../operator-home.component';
import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { ActivatedRoute } from '@angular/router';
import { OperatorEmailService } from '@common/app/shared/core/base/services/email/operator-email.service';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { I18nService } from '@common/app/shared/core/base/services/localization/i18n.service';
import type { OperatorDeploymentUpdateDto } from '@common/app/shared/core/contracts/operator/operator-update.interface';
import { OperatorWorkspaceStore } from '@common/app/shared/ui/context/stores/operator/operator-workspace.store';
import { UserProfileStore } from '@common/app/shared/ui/context/stores/profile/user-profile.store';
import { OperatorConfigurationPopupComponent } from '../operator-configuration-popup/operator-configuration-popup.component';
import { OperatorUpdatePopupComponent } from '../operator-update-popup/operator-update-popup.component';
import { OperatorPageComponent } from './operator-page.component';

const update: OperatorDeploymentUpdateDto = {
  currentVersion: '1.0', availableVersion: '2.0', updateAvailable: true, lastCheckedAt: null, lastUpdatedAt: null,
  progress: { phase: 'IDLE', bytesDownloaded: 0, bytesTotal: 0, percent: 0, message: null, updatedAt: null }
};

function operator() {
  const store = {
    deploymentUpdate: signal<OperatorDeploymentUpdateDto | null>(null), busyAction: signal<string | null>(null),
    configuration: signal(null), error: signal(''), clearFeedback: vi.fn(), loadConfiguration: vi.fn(), clearConfigurationCredentialDrafts: vi.fn(),
    preloadDeploymentUpdate: vi.fn(), loadDeploymentUpdate: vi.fn(), runUpdateAction: vi.fn()
  };
  const id = signal('');
  const allowed = signal(false);
  TestBed.configureTestingModule({ providers: [
    { provide: OperatorWorkspaceStore, useValue: store },
    { provide: UI_BRANDING, useValue: signal({ productName: 'Office', logoUrl: '' }) },
    { provide: I18nService, useValue: { revision: signal(0), currentLanguage: () => 'en', translate: (key: string) => key } },
    { provide: UserProfileStore, useValue: { activeUserId: id, activeUserIsOperator: allowed } }
  ] });
  return { store, id, allowed };
}

function popupServices() {
  const { store } = operator();
  const loadEmail = vi.fn().mockResolvedValue({
    enabled: false, fromEmail: 'info@example.test', fromName: 'Office', providerId: 'smtp',
    revision: 1, credentialConfigured: false,
    availableProviders: [{ id: 'smtp', label: 'SMTP', icon: 'mail', palette: 'blue' }]
  });
  TestBed.configureTestingModule({ providers: [
    provideUiTranslations(I18nService),
    { provide: OperatorEmailService, useValue: { load: loadEmail } },
    { provide: ActivatedRoute, useValue: { snapshot: { data: {} } } },
    { provide: OverlayNavigationStore, useValue: { register: () => Symbol(), unregister: vi.fn() } }
  ] });
  return { store, loadEmail };
}

describe('Operator deployment actions', () => {
  afterEach(() => TestBed.resetTestingModule());

  it('preloads only for a hydrated operator and reflects available updates without triggering another load', () => {
    const { store, id, allowed } = operator();
    const page = TestBed.runInInjectionContext(() => new OperatorPageComponent());
    TestBed.tick();
    id.set('member');
    TestBed.tick();
    expect(store.preloadDeploymentUpdate).not.toHaveBeenCalled();
    allowed.set(true);
    TestBed.tick();
    expect(page['actionItems']()[0]).toMatchObject({ id: 'updates', counter: null });
    store.deploymentUpdate.set(update);
    TestBed.tick();
    expect(page['actionItems']()).toMatchObject([
      { id: 'updates', counter: 1, detail: 'operator.action.updates.available' }, { id: 'configuration' }
    ]);
    expect(store.preloadDeploymentUpdate).toHaveBeenCalledOnce();
  });

  it('replaces the update loader with the published versions, sends menu actions and shows failures once', () => {
    const { store } = popupServices();
    store.busyAction.set('load-update');
    const fixture = TestBed.createComponent(OperatorUpdatePopupComponent);
    const closed = vi.fn();
    fixture.componentInstance.closed.subscribe(closed);
    fixture.detectChanges();
    const host: HTMLElement = fixture.nativeElement;
    const actions = () => host.querySelectorAll<HTMLButtonElement>('.operator-action-popup__actions button');
    expect(store.loadDeploymentUpdate).toHaveBeenCalledOnce();
    expect(host.querySelector('.operator-action-popup--updates')?.getAttribute('aria-busy')).toBe('true');
    expect(host.querySelector('.operator-action-popup__loading')?.textContent).toContain('operator.loading');
    expect(actions()).toHaveLength(2);
    actions().forEach(button => button.click());
    expect(store.runUpdateAction).not.toHaveBeenCalled();

    store.deploymentUpdate.set(update);
    store.busyAction.set(null);
    fixture.detectChanges();
    expect(host.querySelector('.operator-action-popup__loading')).toBeNull();
    expect(host.querySelector('.operator-action-popup__version--available')?.textContent).toBe('2.0');
    actions()[1].click();
    expect(store.runUpdateAction).toHaveBeenCalledExactlyOnceWith('apply-update');

    store.error.set('operator.update.error.check');
    fixture.detectChanges();
    expect(host.querySelector('[role=alert]')?.textContent).toContain('operator.update.error.check');
    store.deploymentUpdate.set({
      ...update, progress: { ...update.progress, phase: 'FAILED', message: 'operator.update.error.failed' }
    });
    fixture.detectChanges();
    expect(host.querySelectorAll('[role=alert]')).toHaveLength(1);
    expect(host.querySelector('[role=alert]')?.textContent).toContain('operator.update.error.failed');
    actions()[2].click();
    expect(store.runUpdateAction).toHaveBeenLastCalledWith('rollback-update');
    host.querySelector<HTMLButtonElement>('[data-guide-control=close]')!.click();
    expect(closed).toHaveBeenCalledOnce();
  });

  it('allows email setup independently when the main configuration is unavailable and clears drafts on close', async () => {
    const { store, loadEmail } = popupServices();
    store.busyAction.set('load-configuration');
    const fixture = TestBed.createComponent(OperatorConfigurationPopupComponent);
    const closed = vi.fn();
    fixture.componentInstance.closed.subscribe(closed);
    fixture.detectChanges();
    const host: HTMLElement = fixture.nativeElement;
    const body = host.querySelector('.operator-action-popup--configuration')!;
    expect(store.loadConfiguration).toHaveBeenCalledOnce();
    expect(body.getAttribute('aria-busy')).toBe('true');
    expect(body.querySelector('.operator-action-popup__loading app-indicator')).not.toBeNull();
    store.busyAction.set(null);
    await fixture.whenStable();
    fixture.detectChanges();
    expect(body.getAttribute('aria-busy')).toBe('false');
    expect(body.querySelector('.operator-action-popup__loading')).toBeNull();
    expect(body.querySelector('.operator-action-popup__branding-editor')).toBeNull();
    expect(loadEmail).toHaveBeenCalledOnce();
    const toggle = body.querySelector<HTMLButtonElement>('app-operator-email-configuration button')!;
    expect(toggle.getAttribute('aria-pressed')).toBe('false');
    toggle.click();
    fixture.detectChanges();
    expect(toggle.getAttribute('aria-pressed')).toBe('true');
    expect(body.querySelector('input[type=password]')).not.toBeNull();
    host.querySelector<HTMLButtonElement>('[data-guide-control=close]')!.click();
    expect(closed).toHaveBeenCalledOnce();
    fixture.destroy();
    expect(store.clearConfigurationCredentialDrafts).toHaveBeenCalledOnce();
    expect(store.clearFeedback).toHaveBeenCalledTimes(2);
  });

  it('blocks conflicting update actions while loading and installing, exposing rollback after failure', async () => {
    const { store } = operator();
    const popup = TestBed.runInInjectionContext(() => new OperatorUpdatePopupComponent());
    const closed = vi.fn();
    popup.closed.subscribe(closed);
    popup.ngOnInit();
    expect(store.clearFeedback).toHaveBeenCalledOnce();
    expect(store.loadDeploymentUpdate).toHaveBeenCalledOnce();
    const items = popup['actionItems'];
    expect(items()).toMatchObject([{ disabled: false }, { disabled: true }]);
    store.busyAction.set('load-update');
    expect(popup['loading']()).toBe(true);
    expect(items()[0]).toMatchObject({ disabled: true, progress: { state: 'loading' } });
    store.deploymentUpdate.set({ ...update, progress: { ...update.progress, phase: 'INSTALLING' } });
    expect(popup['loading']()).toBe(false);
    store.busyAction.set(null);
    expect(popup['busy']()).toBe(false);
    expect(items()).toMatchObject([{ disabled: true }, { disabled: true }]);
    store.deploymentUpdate.set({ ...update, updateAvailable: false, progress: { ...update.progress, phase: 'FAILED' } });
    const retry = items();
    expect(retry.map(item => item.context?.action)).toEqual(['refresh-update', 'apply-update', 'rollback-update']);
    const rollback = retry[2];
    await popup['onAction']({ id: rollback.id, item: rollback, sourceEvent: new Event('click') });
    expect(store.runUpdateAction).not.toHaveBeenCalled();
    await popup['onAction']({ id: rollback.id, item: rollback, context: rollback.context, sourceEvent: new Event('click') });
    expect(store.runUpdateAction).toHaveBeenCalledExactlyOnceWith('rollback-update');
    store.deploymentUpdate.set({ ...update, updateAvailable: false, progress: { ...update.progress, phase: 'COMPLETED' } });
    expect(items().map(item => item.id)).toEqual(['operator-refresh-update']);
    popup['popup']().onClose!(new Event('close'));
    expect(closed).toHaveBeenCalledOnce();
  });

  it('loads the configuration on entry and clears draft credentials and feedback on teardown', () => {
    const { store } = operator();
    const popup = TestBed.runInInjectionContext(() => new OperatorConfigurationPopupComponent());
    const closed = vi.fn();
    popup.closed.subscribe(closed);
    popup.ngOnInit();
    expect(store.clearFeedback).toHaveBeenCalledOnce();
    expect(store.loadConfiguration).toHaveBeenCalledOnce();
    expect(store.clearConfigurationCredentialDrafts).not.toHaveBeenCalled();
    popup['popup']().onClose!(new Event('close'));
    expect(closed).toHaveBeenCalledOnce();
    popup.ngOnDestroy();
    expect(store.clearConfigurationCredentialDrafts).toHaveBeenCalledOnce();
    expect(store.clearFeedback).toHaveBeenCalledTimes(2);
  });

  it('forwards both visible operator actions through the real menu and the page output', () => {
    const { store } = operator();
    store.deploymentUpdate.set(update);
    const fixture = TestBed.createComponent(OperatorPageComponent);
    const selected = vi.fn();
    fixture.componentInstance.actionSelected.subscribe(selected);
    fixture.detectChanges();
    const host: HTMLElement = fixture.nativeElement;
    expect(host.querySelector('.operator-brand')?.getAttribute('aria-label')).toBe('Office');
    const actions = host.querySelectorAll<HTMLButtonElement>('.operator-actions button');
    expect(actions).toHaveLength(2);
    actions.forEach(button => button.click());
    expect(selected.mock.calls).toEqual([['updates'], ['configuration']]);
  });

  it('keeps deployment actions out of the loading surface until setup completes', () => {
    operator();
    const fixture = TestBed.createComponent(OperatorHomeComponent);
    fixture.componentRef.setInput('items', deploymentActions(false));
    fixture.componentRef.setInput('loading', true);
    fixture.detectChanges();
    const host: HTMLElement = fixture.nativeElement;
    expect(host.querySelector('main')?.getAttribute('aria-busy')).toBe('true');
    expect(host.querySelector('.operator-home-loading app-indicator')).not.toBeNull();
    expect(host.querySelector('.operator-actions')).toBeNull();
    fixture.componentRef.setInput('loading', false);
    fixture.detectChanges();
    expect(host.querySelector('.operator-home-loading')).toBeNull();
    expect(host.querySelectorAll('.operator-actions button')).toHaveLength(2);
  });
});
