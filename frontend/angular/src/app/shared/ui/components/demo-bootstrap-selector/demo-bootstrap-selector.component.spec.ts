import { Component, Input } from '@angular/core';
import { PopupComponent } from '@fssrepository/myscoutee-components';
import { LANDING_EXPLANATION_GUIDE } from '@common/app/shared/core/base/services/help/landing-explanation-guide';
import type { UserSelectorListItemDto } from '@common/app/shared/core/contracts/accounts/user.interface';
import { TestBed } from '@angular/core/testing';
import { DEMO_SELECTOR, DemoBootstrapSelectorStore, type DemoSelectorServices } from '@common/app/shared/ui/context/stores/app/demo-bootstrap-selector.store';
import { DemoBootstrapSelectorComponent } from './demo-bootstrap-selector.component';

describe('Demo selector rows', () => {
  afterEach(() => TestBed.resetTestingModule());

  it('enables the red registration action when the first list arrives without a click', () => {
    TestBed.configureTestingModule({ providers: [
      { provide: DEMO_SELECTOR, useValue: { users: {}, isNewProfile: () => false } },
      { provide: LANDING_EXPLANATION_GUIDE, useValue: { registerContext: () => () => {} } }
    ] });
    const fixture = TestBed.createComponent(DemoBootstrapSelectorComponent);
    fixture.detectChanges();
    const update = (key: string, value: unknown) => fixture.componentRef.setInput(key, value);
    update('open', true);
    update('loading', true);
    fixture.detectChanges();
    const button = (): HTMLButtonElement => fixture.nativeElement.querySelector('[data-guide-item="new-profile"]');
    expect(button().disabled).toBe(true);
    update('users', [member]);
    update('loading', false);
    fixture.detectChanges();
    expect(button().classList).toContain('app-menu__palette--red');
    expect(button().disabled).toBe(false);
    update('submitting', true);
    fixture.detectChanges();
    expect(button().disabled).toBe(true);
    update('submitting', false);
    fixture.detectChanges();
    expect(button().disabled).toBe(false);
  });

  it('reuses unchanged rows and refreshes status and selection on a new list', () => {
    const isNewProfile = vi.fn(user => user.id === 'new');
    TestBed.configureTestingModule({ providers: [
      { provide: DEMO_SELECTOR, useValue: { users: {}, isNewProfile } }
    ] });
    const fixture = TestBed.createComponent(DemoBootstrapSelectorComponent);
    const user = { id: 'm', name: ' Member ', city: ' City ', gender: 'woman', status: ' b ' };
    fixture.componentRef.setInput('selectedUserId', ' m ');
    fixture.componentRef.setInput('users', [user, { ...user, id: 'new' }]);
    fixture.detectChanges();
    const component = fixture.componentInstance;
    const rows = component['visibleUsers'];
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ name: 'Member', city: 'City', statusLabel: 'demo.selector.status.blocked' });
    expect(component['selectedUser']).toBe(rows[0]);
    fixture.detectChanges();
    expect(component['visibleUsers']).toBe(rows);
    expect(isNewProfile).toHaveBeenCalledTimes(2);
    fixture.componentRef.setInput('users', [{ ...user, status: 'D' }]);
    fixture.detectChanges();
    expect(component['selectedUser']?.statusClass).toBe('demo-user-item-deleted');
    fixture.componentRef.setInput('users', []);
    fixture.detectChanges();
    expect(component['selectedUser']).toBeNull();
  });
});

// Keep the selector's actual template and menu bindings, without opening browser history entries.
@Component({ selector: 'app-popup', template: '<ng-content />' })
class SelectorPopup {
  @Input() model: unknown;
  @Input() zIndex = 0;
}

const member: UserSelectorListItemDto = {
  id: 'alice', name: 'Alice', gender: 'woman', initials: ' AL ', city: 'Paris',
  avatarUrl: '/api/media/public?key=images%2Falice%2Fportrait%2Flarge.webp'
};

function pending<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}

describe('Demo selector interaction', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => {
    TestBed.resetTestingModule();
    vi.useRealTimers();
  });

  function setup(localModeEnabled = false) {
    type Seed = Awaited<ReturnType<DemoSelectorServices['seed']>>;
    const seed = {
      ensureDemoSelectorReady: vi.fn<Seed['ensureDemoSelectorReady']>().mockResolvedValue(undefined),
      ensureUserReady: vi.fn<Seed['ensureUserReady']>().mockResolvedValue(undefined)
    };
    const load = vi.fn<DemoSelectorServices['users']['loadAvailableDemoUsers']>().mockResolvedValue([member]);
    const selector: DemoSelectorServices = {
      loadComponent: async () => DemoBootstrapSelectorComponent,
      isNewProfile: user => user.id === 'new',
      users: { localModeEnabled, loadAvailableDemoUsers: load, prepareDemoUserSession: vi.fn() },
      seed: async () => seed
    };
    TestBed.configureTestingModule({ providers: [
      { provide: DEMO_SELECTOR, useValue: selector },
      { provide: LANDING_EXPLANATION_GUIDE, useValue: { registerContext: () => () => {} } }
    ] }).overrideComponent(DemoBootstrapSelectorComponent, {
      remove: { imports: [PopupComponent] }, add: { imports: [SelectorPopup] }
    });
    const store = TestBed.inject(DemoBootstrapSelectorStore);
    const fixture = TestBed.createComponent(DemoBootstrapSelectorComponent);
    const component = fixture.componentInstance;
    const host: HTMLElement = fixture.nativeElement;
    const model = () => component['popupModel']();
    const onSelect = vi.fn<Parameters<typeof store.openDemoBootstrapSelector>[0]['onSelect']>();
    const onClose = vi.fn();
    const open = (options: Partial<Parameters<typeof store.openDemoBootstrapSelector>[0]> = {}) => {
      store.openDemoBootstrapSelector({ mode: 'member', onClose, onSelect, ...options });
      fixture.detectChanges();
    };
    const advance = async (ms = 150) => {
      await vi.advanceTimersByTimeAsync(ms);
      fixture.detectChanges();
    };
    const menu = (id: string) => {
      const control = model().headerControls?.find(value => value.id === id);
      if (!control || !('kind' in control) || control.kind !== 'menu') throw new Error('Missing selector menu ' + id);
      return control;
    };
    const choose = (id: string) => {
      const control = menu(id === 'new-profile' ? id : 'selector-role');
      const item = control.items!.find(value => value.id === id)!;
      model().onMenuSelect!({ control, itemSelect: { id, item, context: item.context, sourceEvent: new MouseEvent('click') } });
    };
    const click = (selector: string) => host.querySelector<HTMLButtonElement>(selector)!.click();
    const escape = () => window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
    fixture.detectChanges();
    return { fixture, host, component, model, menu, choose, click, escape, store, seed, load, open, onSelect, onClose, advance };
  }

  it('emits standalone selection, profile creation, retry and close only when available', () => {
    const { fixture, component, model, choose, click, host } = setup();
    const selected = vi.fn(), create = vi.fn(), retry = vi.fn(), close = vi.fn();
    component.userSelected.subscribe(selected);
    component.newProfileRequested.subscribe(create);
    component.retryRequested.subscribe(retry);
    component.closeRequested.subscribe(close);
    const input = (key: string, value: unknown) => { fixture.componentRef.setInput(key, value); fixture.detectChanges(); };
    input('open', true);
    input('title', 'Available profiles');
    input('users', [{ ...member, locationRequired: true }, { ...member, id: 'new' }]);
    expect(model().title).toBe('Available profiles');
    expect(host.querySelectorAll('.demo-user-item')).toHaveLength(1);
    const photo = host.querySelector<HTMLImageElement>('.demo-user-item-location img')!;
    expect(photo.src).toContain('small.webp');
    photo.dispatchEvent(new Event('load'));
    expect(photo.classList.contains('is-loaded')).toBe(true);
    photo.dispatchEvent(new Event('error'));
    expect(photo.classList.contains('is-loaded')).toBe(false);
    click('.demo-user-item');
    expect(selected).toHaveBeenCalledExactlyOnceWith(member.id);
    choose('new-profile');
    expect(create).toHaveBeenCalledOnce();
    input('errorMessage', 'Unavailable');
    input('submitting', true);
    click('.demo-user-retry-btn');
    choose('new-profile');
    model().onClose!(new Event('click'));
    expect(create).toHaveBeenCalledOnce();
    expect(retry).not.toHaveBeenCalled();
    expect(close).not.toHaveBeenCalled();
    input('submitting', false);
    click('.demo-user-retry-btn');
    model().onClose!(new Event('click'));
    expect(retry).toHaveBeenCalledOnce();
    expect(close).toHaveBeenCalledOnce();
  });

  it('blocks stale profile and retry clicks as soon as the host starts a request', () => {
    const { fixture, component, menu, click } = setup();
    const selected = vi.fn(), retry = vi.fn();
    component.userSelected.subscribe(selected);
    component.retryRequested.subscribe(retry);
    fixture.componentRef.setInput('open', true);
    fixture.componentRef.setInput('users', [member]);
    fixture.detectChanges();
    const disabled = menu('new-profile').items![0].disabled;
    const profileDisabled = () => typeof disabled === 'function' ? disabled() : disabled;
    expect(profileDisabled()).toBe(false);
    // The host can start submission while the existing row is still clickable.
    fixture.componentRef.setInput('submitting', true);
    click('.demo-user-item');
    expect(selected).not.toHaveBeenCalled();
    expect(profileDisabled()).toBe(true);
    fixture.componentRef.setInput('submitting', false);
    fixture.componentRef.setInput('errorMessage', 'Unavailable');
    fixture.detectChanges();
    expect(profileDisabled()).toBe(false);
    fixture.componentRef.setInput('loading', true);
    click('.demo-user-retry-btn');
    expect(retry).not.toHaveBeenCalled();
    expect(profileDisabled()).toBe(true);
  });

  it('seeds all selectable roles once, prepares the chosen member and keeps completion visible until entry', async () => {
    const { seed, open, advance, host, component, load, onSelect, click, escape, onClose, store } = setup(true);
    seed.ensureDemoSelectorReady.mockImplementation(async (_, report) => {
      report!({ percent: 34, label: 'Preparing users', stage: 'users' });
    });
    const prepared = pending<void>();
    seed.ensureUserReady.mockImplementation(async (_, __, report) => {
      report({ percent: 72, label: 'Preparing session', stage: 'session' });
      await prepared.promise;
    });
    const accepted = pending<boolean>();
    onSelect.mockReturnValue(accepted.promise);
    const progress = () => host.querySelector('[role=progressbar]')?.getAttribute('aria-valuenow');
    open({ selectableModes: ['member', 'admin'] });
    await advance();
    expect(seed.ensureDemoSelectorReady).toHaveBeenCalledExactlyOnceWith('union', expect.any(Function));
    expect(progress()).toBe('34');
    expect(load).not.toHaveBeenCalled();
    await advance(500);
    click('.demo-user-item');
    await advance();
    expect(seed.ensureUserReady).toHaveBeenCalledExactlyOnceWith(member.id, 'member', expect.any(Function));
    expect(host.querySelector('.demo-user-selected-session')?.textContent).toContain('Alice');
    expect(progress()).toBe('72');
    escape();
    expect(onClose).not.toHaveBeenCalled();
    prepared.resolve();
    await advance(239);
    expect(component.loadingStage).toBe('sessionReady');
    expect(progress()).toBe('100');
    expect(onSelect).not.toHaveBeenCalled();
    await advance(1);
    expect(onSelect).toHaveBeenCalledExactlyOnceWith(member.id, 'member', member);
    expect(progress()).toBe('100');
    accepted.resolve(true);
    await advance();
    expect(store.demoBootstrapSelector()).toBeNull();
    expect(host.querySelector('.demo-user-stage')).toBeNull();
    expect(component.submitting).toBe(false);
  });

  it('discards late role responses and applies the active role filter and header controls', async () => {
    const { open, load, menu, model, choose, click, host, advance, onSelect } = setup();
    const admins = pending<UserSelectorListItemDto[]>();
    load.mockReturnValueOnce(admins.promise).mockResolvedValueOnce([
      { ...member, id: 'operator' }, { ...member, id: 'new' }, { ...member, id: 'hidden' }
    ]);
    open({ title: ' Choose ', users: [member], selectableModes: ['member', 'admin', 'operator'],
      onNewProfile: vi.fn(), acceptsUser: (user, role) => role === 'member' || user.id !== 'hidden' });
    await advance();
    expect(model().title).toBe('Choose');
    expect(menu('new-profile').items).toHaveLength(1);
    choose('member');
    expect(load).not.toHaveBeenCalled();
    choose('admin');
    await advance();
    expect(host.querySelector('[role=progressbar]')?.hasAttribute('aria-valuenow')).toBe(false);
    expect(menu('selector-role').trigger?.icon).toBe('admin_panel_settings');
    choose('operator');
    await advance();
    expect(menu('selector-role').trigger?.icon).toBe('dns');
    expect(model().headerControls?.map(control => control.id)).toEqual(['selector-role']);
    admins.resolve([{ ...member, id: 'admin' }]);
    await advance();
    expect(load.mock.calls).toEqual([['admin'], ['operator']]);
    expect(host.querySelectorAll('.demo-user-item')).toHaveLength(1);
    click('[data-user-id=operator]');
    expect(onSelect).toHaveBeenCalledWith('operator', 'operator', expect.objectContaining({ id: 'operator' }));
  });

  it('retries failed list loading and missing automatic selection, then opens the requested HTTP member', async () => {
    const { open, load, seed, advance, component, click, onSelect } = setup();
    load.mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce([]);
    open({ autoSelectUserId: ' alice ' });
    await advance();
    expect(component.errorMessage).toBe('demo.selector.load.error');
    click('.demo-user-retry-btn');
    await advance();
    expect(component.errorMessage).toBe('demo.session.open.error');
    expect(onSelect).not.toHaveBeenCalled();
    click('.demo-user-retry-btn');
    await advance();
    expect(onSelect).toHaveBeenCalledExactlyOnceWith('alice', 'member', member);
    expect(seed.ensureUserReady).not.toHaveBeenCalled();
    expect(component.open).toBe(false);
  });

  it('prevents duplicate HTTP selection and renders the reason for refused entry before retry', async () => {
    const { open, load, onSelect, host, component, advance, click, choose, escape, onClose } = setup();
    const response = pending<string>();
    onSelect.mockReturnValueOnce(response.promise).mockRejectedValueOnce(new Error('offline'));
    open({ selectableModes: ['member', 'admin'] });
    await advance();
    click('.demo-user-item');
    click('.demo-user-item');
    choose('admin');
    escape();
    expect(onSelect).toHaveBeenCalledOnce();
    expect(load).toHaveBeenCalledOnce();
    expect(onClose).not.toHaveBeenCalled();
    expect(host.querySelector<HTMLButtonElement>('.demo-user-item-selected')?.disabled).toBe(true);
    response.resolve('  Region unavailable  ');
    await advance();
    expect(component.errorMessage).toBe('Region unavailable');
    expect(component.submitting).toBe(false);
    click('.demo-user-retry-btn');
    await advance();
    click('.demo-user-item');
    await advance();
    expect(component.errorMessage).toBe('demo.session.open.error');
    expect(onSelect).toHaveBeenCalledTimes(2);
    escape();
    await advance();
    expect(onClose).toHaveBeenCalledOnce();
    expect(component.open).toBe(false);
  });

  it('recovers from failed local session preparation without calling the entry callback', async () => {
    const { open, seed, onSelect, component, advance, click, host } = setup(true);
    seed.ensureUserReady.mockRejectedValueOnce(new Error('failed seed'));
    open({ mode: 'admin', users: [member] });
    await advance(700);
    expect(seed.ensureDemoSelectorReady).toHaveBeenCalledWith('admin', expect.any(Function));
    click('.demo-user-item');
    await advance();
    expect(component.errorMessage).toBe('Unable to open demo session.');
    expect(onSelect).not.toHaveBeenCalled();
    click('.demo-user-retry-btn');
    await advance(700);
    expect(host.querySelector('.demo-user-item-selected')).toBeNull();
    expect(host.querySelector<HTMLButtonElement>('.demo-user-item')?.disabled).toBe(false);
  });

  it('unlocks member creation when setup completes and permits recovery when setup fails', async () => {
    const { open, onSelect, choose, component, advance, click, host } = setup();
    const creating = pending<boolean>();
    const create = vi.fn<() => Promise<boolean>>().mockReturnValueOnce(creating.promise)
      .mockRejectedValueOnce(new Error('offline'));
    open({ onNewProfile: create });
    await advance();
    choose('new-profile');
    choose('new-profile');
    expect(create).toHaveBeenCalledOnce();
    expect(host.querySelector<HTMLButtonElement>('.demo-user-item')?.disabled).toBe(true);
    creating.resolve(true);
    await advance();
    expect(component.submitting).toBe(false);
    choose('new-profile');
    await advance();
    expect(component.errorMessage).toBe('Unable to open profile setup.');
    expect(onSelect).not.toHaveBeenCalled();
    click('.demo-user-retry-btn');
    await advance();
    expect(component.errorMessage).toBe('');
    expect(component.open).toBe(true);
  });

  it('ignores a closed request’s seed progress and completion after reopening with a different role', async () => {
    const { open, seed, load, onClose, component, escape, advance, host } = setup(true);
    const first = pending<void>();
    seed.ensureDemoSelectorReady.mockReturnValueOnce(first.promise);
    open();
    await advance();
    const report = seed.ensureDemoSelectorReady.mock.calls[0][1]!;
    const consumed = new KeyboardEvent('keydown', { key: 'Escape', cancelable: true });
    consumed.preventDefault();
    window.dispatchEvent(consumed);
    expect(onClose).not.toHaveBeenCalled();
    escape();
    await advance();
    expect(onClose).toHaveBeenCalledOnce();
    open({ mode: 'operator', users: [{ ...member, id: 'operator' }] });
    await advance(700);
    report({ percent: 42, label: 'Previous request', stage: 'users' });
    first.resolve();
    await advance(600);
    expect(component.loadingLabel).not.toBe('Previous request');
    expect(host.querySelector('[data-user-id=operator]')).not.toBeNull();
    expect(load).not.toHaveBeenCalled();
  });

  it('only seeds the requested role set if the operator switches role before the first paint', async () => {
    const { open, seed, advance, menu, choose, host, load, onSelect } = setup(true);
    const preparing = pending<void>();
    seed.ensureDemoSelectorReady.mockReturnValueOnce(preparing.promise);
    const live = (value: unknown) => typeof value === 'function' ? value() : value;
    open({ selectableModes: ['member', 'admin'], onNewProfile: vi.fn() });
    const creation = menu('new-profile').items![0];
    const roles = menu('selector-role').items!;
    expect(live(creation.disabled)).toBe(true);
    expect(live(roles[0].active)).toBe(true);
    expect(live(roles[1].active)).toBe(false);
    choose('admin');
    await advance();
    expect(live(roles[1].active)).toBe(true);
    expect(seed.ensureDemoSelectorReady).toHaveBeenCalledExactlyOnceWith('union');
    expect(host.querySelector('[role=progressbar]')?.hasAttribute('aria-valuenow')).toBe(false);
    expect(load).not.toHaveBeenCalled();
    preparing.resolve();
    await advance();
    expect(load).toHaveBeenCalledExactlyOnceWith('admin');
    host.querySelector<HTMLButtonElement>('.demo-user-item')!.click();
    expect(live(roles[0].disabled)).toBe(true);
    expect(live(menu('selector-role').trigger?.disabled)).toBe(true);
    await advance(500);
    expect(onSelect).toHaveBeenCalledExactlyOnceWith('alice', 'admin', member);
  });

  it('ignores a late list loading error as well as late menu events after the selector has closed', async () => {
    const { open, advance, choose, menu, model, load, escape, component, host } = setup();
    const previous = pending<UserSelectorListItemDto[]>();
    load.mockImplementationOnce(async () => { await previous.promise; throw new Error('expired'); });
    open({ selectableModes: ['member', 'admin'] });
    await advance();
    const control = menu('selector-role');
    const item = control.items![1];
    const select = model().onMenuSelect!;
    choose('admin');
    await advance();
    previous.resolve([]);
    await advance();
    expect(component.errorMessage).toBe('');
    expect(host.querySelector('[data-user-id=alice]')).not.toBeNull();
    escape();
    await advance();
    escape();
    select({ control, itemSelect: { id: 'admin', item, sourceEvent: new MouseEvent('click') } });
    await advance();
    expect(component.open).toBe(false);
    expect(load).toHaveBeenCalledTimes(2);
  });

  it('ignores stale creation and role options that are not offered by the new selector', async () => {
    const { open, advance, menu, model, load, component } = setup();
    const create = vi.fn();
    open({ users: [member], selectableModes: ['member', 'operator'], onNewProfile: create });
    await advance();
    const select = model().onMenuSelect!;
    const role = menu('selector-role'), createControl = menu('new-profile');
    const item = createControl.items![0];
    select({ control: createControl, itemSelect: { id: item.id, item, sourceEvent: new MouseEvent('click') } });
    expect(create).not.toHaveBeenCalled();
    open({ users: [member], selectableModes: ['member', 'admin'] });
    await advance();
    select({ control: role, itemSelect: { id: 'operator', item: role.items![1], sourceEvent: new MouseEvent('click') } });
    select({ control: createControl, itemSelect: { id: item.id, item, context: item.context, sourceEvent: new MouseEvent('click') } });
    await advance();
    expect(component.submitting).toBe(false);
    expect(load).not.toHaveBeenCalled();
    expect(create).not.toHaveBeenCalled();
  });

  it('keeps an invalid account identifier inert, then permits a valid account with no image', async () => {
    const { open, advance, host, click, onSelect, component } = setup();
    onSelect.mockResolvedValueOnce(false);
    open({ users: [
      { ...member, id: '  ', avatarUrl: '', name: '', initials: '', city: '', gender: 'man' },
      { ...member, avatarUrl: '', status: 'D' }
    ] });
    await advance();
    expect(host.querySelectorAll('.user-avatar')).toHaveLength(1);
    expect(host.querySelector('.demo-user-item-deleted .user-avatar')?.textContent?.trim()).toBe('AL');
    click('.demo-user-item');
    expect(onSelect).not.toHaveBeenCalled();
    click('[data-user-id=alice]');
    await advance();
    expect(onSelect).toHaveBeenCalledOnce();
    expect(component.errorMessage).toBe('demo.session.open.error');
    expect(component.submitting).toBe(false);
  });

  it.each(['before preparation', 'during preparation', 'during completion'])(
    'stops preparing the old local session when replaced %s', async stage => {
      const { open, advance, click, seed, component, onSelect, host } = setup(true);
      const preparing = pending<void>();
      if (stage === 'during preparation') seed.ensureUserReady.mockReturnValueOnce(preparing.promise);
      open({ users: [member] });
      await advance(700);
      click('.demo-user-item');
      if (stage !== 'before preparation') await advance();
      if (stage === 'during completion') expect(component.loadingStage).toBe('sessionReady');
      open({ mode: 'operator', users: [{ ...member, id: 'replacement' }] });
      if (stage === 'during preparation') {
        seed.ensureUserReady.mock.calls[0][2]({ percent: 73, label: 'Old progress', stage: 'session' });
        expect(component.loadingLabel).not.toBe('Old progress');
        preparing.resolve();
      }
      await advance(700);
      expect(seed.ensureUserReady).toHaveBeenCalledTimes(stage === 'before preparation' ? 0 : 1);
      expect(host.querySelector('[data-user-id=replacement]')).not.toBeNull();
      expect(component.errorMessage).toBe('');
      expect(onSelect).not.toHaveBeenCalled();
    });

  it.each(['entry declined', 'entry failed', 'profile created', 'creation failed'])(
    'does not change another selector after the previous request finishes with %s', async result => {
      const { open, choose, onSelect, advance, click, component, host } = setup();
      const completion = pending<void>();
      const finish = async () => {
        await completion.promise;
        if (result.endsWith('failed')) throw new Error('previous request');
        return result === 'profile created';
      };
      onSelect.mockImplementationOnce(finish);
      open({ users: [member], onNewProfile: finish });
      await advance();
      if (result.startsWith('entry')) click('.demo-user-item');
      else choose('new-profile');
      expect(component.submitting).toBe(true);
      open({ mode: 'admin', users: [{ ...member, id: 'replacement' }] });
      await advance();
      completion.resolve();
      await advance();
      expect(host.querySelector('[data-user-id=replacement]')).not.toBeNull();
      expect(component.errorMessage).toBe('');
      expect(component.submitting).toBe(false);
    });

  it('prepares local users after the paint delay on hosts without an animation frame API', async () => {
    const { open, seed, advance, host } = setup(true);
    vi.stubGlobal('requestAnimationFrame', undefined);
    try {
      open({ users: [member] });
      await advance(79);
      expect(seed.ensureDemoSelectorReady).not.toHaveBeenCalled();
      await advance(700);
      expect(seed.ensureDemoSelectorReady).toHaveBeenCalledOnce();
      expect(host.querySelector('[data-user-id=alice]')).not.toBeNull();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('does not replace a newly opened selector with an old session preparation error', async () => {
    const { open, click, seed, advance, host, component, onSelect } = setup(true);
    let fail!: (reason: Error) => void;
    seed.ensureUserReady.mockReturnValueOnce(new Promise<void>((_, reject) => { fail = reject; }));
    open({ users: [member] });
    await advance(700);
    click('.demo-user-item');
    await advance();
    expect(seed.ensureUserReady).toHaveBeenCalledOnce();
    open({ mode: 'operator', users: [{ ...member, id: 'replacement' }] });
    fail(new Error('Old session unavailable'));
    await advance(700);
    expect(component.errorMessage).toBe('');
    expect(host.querySelector('[data-user-id=replacement]')).not.toBeNull();
    expect(onSelect).not.toHaveBeenCalled();
  });
  it('clamps a non-finite progress report without retaining the last successful percentage', () => {
    const { fixture, component } = setup();
    fixture.componentRef.setInput('loadingProgress', 75);
    fixture.detectChanges();
    expect(component['loadingPosition']).toBe(0.75);
    fixture.componentRef.setInput('loadingProgress', Number.NaN);
    fixture.detectChanges();
    expect(component['loadingPosition']).toBe(0);
  });

  it('prepares the account using the active transport if local mode ends before the popup paints', async () => {
    const { open, seed, advance, click, onSelect } = setup(true);
    const users = TestBed.inject(DEMO_SELECTOR).users;
    open({ users: [member] });
    await advance(900);
    click('.demo-user-item');
    Object.defineProperty(users, 'localModeEnabled', { value: false });
    await advance(900);
    expect(seed.ensureUserReady).not.toHaveBeenCalled();
    expect(users.prepareDemoUserSession).toHaveBeenCalledExactlyOnceWith(member.id, expect.any(Function));
    expect(onSelect).toHaveBeenCalledOnce();
  });

  it.each(['select', 'create'])('does not handle a pending %s event after the host hides the selector', async action => {
    const { open, fixture, choose, click, onSelect, advance } = setup();
    const create = vi.fn(async () => true);
    open({ onNewProfile: create });
    await advance();
    fixture.componentRef.setInput('open', false);
    if (action === 'select') click('.demo-user-item');
    else choose('new-profile');
    await advance();
    expect(onSelect).not.toHaveBeenCalled();
    expect(create).not.toHaveBeenCalled();
  });

  it('cancels automatic entry when the host closes the selector while checking eligibility', async () => {
    const { open, store, onSelect, advance, component } = setup();
    const acceptsUser = vi.fn(() => {
      store.closeDemoBootstrapSelector();
      return false;
    });
    open({ acceptsUser, autoSelectUserId: member.id });
    await advance();
    expect(acceptsUser).toHaveBeenCalled();
    expect(component.open).toBe(false);
    expect(onSelect).not.toHaveBeenCalled();
  });
});
