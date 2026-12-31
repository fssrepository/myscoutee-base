import { TestBed } from '@angular/core/testing';
import { ActivatedRoute } from '@angular/router';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { OperatorEmailService } from '@common/app/shared/core/base/services/email/operator-email.service';
import type { OperatorEmailConfiguration } from '@common/app/shared/core/contracts/email/operator-email.interface';
import { OperatorEmailConfigurationComponent } from './operator-email-configuration.component';

const config: OperatorEmailConfiguration = {
  revision: 6, enabled: true, fromEmail: 'info@example.test', fromName: 'Community', providerId: 'smtp',
  credentialConfigured: true,
  availableProviders: [
    { id: 'smtp', label: 'SMTP', icon: 'mail', palette: 'blue' },
    { id: 'api', label: 'API', icon: 'web', palette: 'green' }
  ]
};

async function email(initial: OperatorEmailConfiguration | Error = config) {
  const load = initial instanceof Error ? vi.fn().mockRejectedValue(initial) : vi.fn().mockResolvedValue(initial);
  const save = vi.fn();
  TestBed.configureTestingModule({ providers: [
    { provide: OperatorEmailService, useValue: { load, save } },
    { provide: ActivatedRoute, useValue: { snapshot: { data: {} } } }
  ] });
  const fixture = TestBed.createComponent(OperatorEmailConfigurationComponent);
  const view = fixture.componentInstance;
  const root = fixture.nativeElement as HTMLElement;
  const clickToggle = () => {
    root.querySelector<HTMLButtonElement>('.operator-action-popup__on-off-toggle button')!.click();
    fixture.detectChanges();
  };
  const select = (id: string) => {
    view['selectProvider']({ id, item: { id }, sourceEvent: new Event('click') });
    fixture.detectChanges();
  };
  const action = () => view['saveItems']()[0];
  const submit = () => view['save']();
  fixture.detectChanges();
  expect(action().disabled).toBe(true);
  await fixture.whenStable();
  fixture.detectChanges();
  return { view, root, fixture, clickToggle, select, action, submit, save };
}

describe('Operator email configuration', () => {
  afterEach(() => TestBed.resetTestingModule());

  it('disables the toggle when providers are unavailable and distinguishes backend failure', async () => {
    const { clickToggle, root, action, save, submit } = await email({ ...config, enabled: false, availableProviders: [] });
    clickToggle();
    expect(root.querySelector('button')?.disabled).toBe(true);
    expect(root.querySelector('input')).toBeNull();
    expect(root.querySelector('[role=alert]')).toBeNull();
    expect(action().disabled).toBe(true);
    await submit();
    expect(save).not.toHaveBeenCalled();
  });

  it('shows a load error without making an empty configuration writable', async () => {
    const { root, view, action } = await email(new Error('offline'));
    expect(root.querySelector('[role=alert]')).not.toBeNull();
    expect(view['draft']()).toBeNull();
    expect(action().disabled).toBe(true);
  });

  it('discards credentials when changing provider and requires a new one for that provider', async () => {
    const { select, view, root, action } = await email();
    expect(view['providerTrigger']().label).toBe('SMTP');
    expect(view['providerItems']().map(item => item.id)).toEqual(['smtp', 'api']);
    expect(root.querySelector('input[type=password]')?.getAttribute('autocomplete')).toBe('new-password');
    view['credential'].set('temporary');
    select('smtp');
    expect(view['credential']()).toBe('');
    expect(view['draft']()?.credentialConfigured).toBe(true);
    select('api');
    expect(view['providerTrigger']().label).toBe('API');
    expect(view['draft']()?.credentialConfigured).toBe(false);
    expect(action().disabled).toBe(true);
    view['credential'].set('token');
    expect(action().disabled).toBe(false);
    select('unknown');
    view['credential'].set('token');
    expect(view['providerTrigger']().label).toBe('operator.email.selectProvider');
    expect(action().disabled).toBe(true);
  });

  it('validates sender and credential boundaries and treats whitespace-only changes as unchanged', async () => {
    const { view, action, save, submit } = await email();
    const update = (name: string, address: string, key: string) => {
      view['field']('fromName', name);
      view['field']('fromEmail', address);
      view['credential'].set(key);
      return action().disabled;
    };
    expect(update(' Community ', ' info@example.test ', '  ')).toBe(true);
    expect(update('New', '', 'key')).toBe(true);
    expect(update('New', 'invalid', 'key')).toBe(true);
    expect(update('New', config.fromEmail, 'key\r\nsecond')).toBe(true);
    expect(update('N'.repeat(101), config.fromEmail, '')).toBe(true);
    expect(update('N'.repeat(100), config.fromEmail, 'k'.repeat(4096))).toBe(false);
    expect(update('New', config.fromEmail, 'k'.repeat(4097))).toBe(true);
    await submit();
    expect(save).not.toHaveBeenCalled();
  });

  it('saves a revision once, blocks duplicate submission, and clears the credential after acknowledgement', async () => {
    const { view, action, root, fixture, submit, save } = await email();
    const input = root.querySelector<HTMLInputElement>('input[type=password]')!;
    input.value = 'new-token';
    input.dispatchEvent(new Event('input'));
    fixture.detectChanges();
    expect(action().disabled).toBe(false);
    let finish!: (value: OperatorEmailConfiguration) => void;
    save.mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
    const pending = submit();
    expect(action()).toMatchObject({ disabled: true, progress: { state: 'loading' } });
    expect(view['providerTrigger']().disabled).toBe(true);
    await submit();
    expect(save).toHaveBeenCalledExactlyOnceWith({
      expectedRevision: 6, enabled: true, providerId: 'smtp', fromName: config.fromName,
      fromEmail: config.fromEmail, credential: 'new-token', clearCredential: false
    });
    finish({ ...config, revision: 7 });
    await pending;
    fixture.detectChanges();
    expect(view['persisted']()?.revision).toBe(7);
    expect(root.querySelector('[role=status]')).not.toBeNull();
    expect(view['credential']()).toBe('');
    expect(action().disabled).toBe(true);
    await fixture.whenStable();
    const next = root.querySelector<HTMLInputElement>('input[type=password]')!;
    next.value = 'second-token';
    next.dispatchEvent(new Event('input'));
    fixture.detectChanges();
    expect(root.querySelector('[role=status]')).toBeNull();
    expect(action().disabled).toBe(false);
    expect(save).toHaveBeenCalledOnce();
  });

  it('can retry disabling email without removing a retained key and wipes unsaved secrets on teardown', async () => {
    const { root, clickToggle, action, save, submit, view, fixture } = await email();
    clickToggle();
    expect(root.querySelector('input')).toBeNull();
    expect(action().disabled).toBe(false);
    save.mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce({ ...config, enabled: false });
    await submit();
    fixture.detectChanges();
    expect(root.querySelector('[role=alert]')).not.toBeNull();
    expect(view['persisted']()?.enabled).toBe(true);
    expect(action().disabled).toBe(false);
    await submit();
    fixture.detectChanges();
    expect(save).toHaveBeenLastCalledWith(expect.objectContaining({ enabled: false, credential: '', clearCredential: false }));
    expect(root.querySelector('[role=alert]')).toBeNull();
    expect(view['persisted']()?.enabled).toBe(false);
    clickToggle();
    expect(view['saved']()).toBe(false);
    view['credential'].set('temporary');
    fixture.destroy();
    expect(view['credential']()).toBe('');
  });

  it('keeps a closed editor empty when the initial provider list finishes late', async () => {
    let finish!: (value: OperatorEmailConfiguration) => void;
    const pending = new Promise<OperatorEmailConfiguration>(resolve => { finish = resolve; });
    TestBed.configureTestingModule({ providers: [
      { provide: OperatorEmailService, useValue: { load: () => pending } },
      { provide: ActivatedRoute, useValue: { snapshot: { data: {} } } }
    ] });
    const fixture = TestBed.createComponent(OperatorEmailConfigurationComponent);
    fixture.detectChanges();
    const view = fixture.componentInstance;
    expect(view['providerItems']()).toEqual([]);
    fixture.destroy();
    finish(config);
    await pending;
    expect(view['draft']()).toBeNull();
    expect(view['persisted']()).toBeNull();
  });

  it('ignores a successful provider save after the editor has been closed', async () => {
    const { root, view, fixture, save, submit } = await email();
    const input = root.querySelector<HTMLInputElement>('input[type=password]')!;
    input.value = 'temporary';
    input.dispatchEvent(new Event('input'));
    fixture.detectChanges();
    let finish!: (value: OperatorEmailConfiguration) => void;
    save.mockReturnValueOnce(new Promise<OperatorEmailConfiguration>(resolve => { finish = resolve; }));
    const pending = submit();
    expect(save).toHaveBeenCalledOnce();
    fixture.destroy();
    finish({ ...config, revision: 7 });
    await pending;
    expect(view['credential']()).toBe('');
    expect(view['persisted']()?.revision).toBe(config.revision);
    expect(view['saved']()).toBe(false);
  });

});
