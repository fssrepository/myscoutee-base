// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { UiProvider } from '@fssrepository/myscoutee-components';
import { Profile, editedProfile } from './Profile';
import { McpAuthorization, Integrations, authorizationRequest } from './Integrations';
import { Injector, signal } from '../runtime/services.js';
import { SessionService } from '@shared/core/base/services/accounts/session.service';
import { IntegrationService } from '@shared/core/base/services/integrations/integration.service';
import { ACTIVE_PROFILE } from '@shared/core/base/application-services';
import { IntegrationSettingsStore } from '@shared/ui/context/stores/profile/integration-settings.store';

const t = key => key;
let root, host;
beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  history.replaceState(null, '', '/');
  vi.unstubAllGlobals();
});

describe('Profile', () => {
  it('updates only editable fields and promotes onboarding after a valid submission', () => {
    const user = { id: 'alice', name: 'Alice', profileStatus: 'onboarding', admin: false, about: 'Bio', images: [] };
    const draft = { name: '  Alice Miller ', images: ['photo'], admin: true, profileStatus: 'inactive' };
    const saved = editedProfile(user, draft);
    expect(saved).toEqual({ ...user, name: 'Alice Miller', initials: 'AM', images: ['photo'],
      profileStatus: 'public', deletedAtIso: null });
    expect(saved.images).not.toBe(draft.images);
    expect(editedProfile(user, { ...draft, name: '   ' })).toBeNull();
    expect(editedProfile(user, { ...draft, name: 'A'.repeat(81) })).toBeNull();
  });

  it('blocks dismissal while onboarding is being saved and restores close after failure', async () => {
    let finish;
    const user = { id: 'alice', name: 'Alice', profileStatus: 'onboarding', images: [] };
    const services = {
      profiles: {
        activeUserProfile: () => user, activeUserId: () => user.id,
        activeUserIsAdmin: () => false, activeUserIsOperator: () => false
      },
      users: { saveUserProfile: () => new Promise(resolve => { finish = resolve; }) }
    };
    const onCancel = vi.fn();
    await act(async () => root.render(<Profile services={services} t={t} user={user}
      identity={() => user.id} onCancel={onCancel}/>));
    expect(host.querySelector('.ui-popup__close')).not.toBeNull();
    await act(async () => host.querySelector('button[type="submit"]').click());
    expect(host.querySelector('.ui-popup__close')).toBeNull();
    await act(async () => { document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })); });
    expect(onCancel).not.toHaveBeenCalled();
    await act(async () => finish(null));
    await act(async () => host.querySelector('.ui-popup__close').click());
    expect(onCancel).toHaveBeenCalledOnce();
  });

  it('keeps new account counters when submitting and drops callbacks after a session change', async () => {
    let identity = 'account';
    const user = { id: 'alice', name: 'Alice', profileStatus: 'public', images: [] };
    const services = {
      profiles: {
        activeUserProfile: () => ({ ...user, activities: { notifications: 5 } }),
        activeUserId: () => user.id, activeUserIsAdmin: () => false, activeUserIsOperator: () => false
      },
      users: { saveUserProfile: vi.fn(async profile => { identity = 'other'; return profile; }) }
    };
    const onSaved = vi.fn();
    await act(async () => root.render(<Profile services={services} t={t} user={user}
      identity={() => identity} onSaved={onSaved} />));
    expect(host.querySelector('input[name="headline"]')).toBeNull();
    await act(async () => host.querySelector('[aria-label="profile.type.select.aria"]').click());
    await act(async () => document.querySelector('[data-guide-item="profile-type-host only"]').click());
    await act(async () => host.querySelector('[aria-label="profile.visibility.change.aria"]').click());
    await act(async () => document.querySelector('[data-guide-item="profile-status-friends only"]').click());
    await act(async () => host.querySelector('button[type="submit"]').click());
    expect(services.users.saveUserProfile).toHaveBeenCalledWith(expect.objectContaining({
      name: user.name, profileType: 'host only', profileStatus: 'friends only', activities: { notifications: 5 }
    }));
    expect(onSaved).not.toHaveBeenCalled();
  });
});

describe('Client credentials', () => {
  it('confirms key generation and clears the revealed key on a profile switch', async () => {
    const scope = new Injector();
    const profiles = { activeUserId: signal('alice'), activeUserIsAdmin: signal(false), activeUserIsOperator: signal(false) };
    const integrations = {
      absoluteBaseUrl: path => path,
      loadSettings: vi.fn(async () => ({ baseUrl: '/api', maxBatchSize: 1, maxActiveTokens: 1, tokens: [] })),
      createToken: vi.fn(async name => ({ token: { id: 'token', name, prefix: 'AB' }, value: 'AB-once' }))
    };
    scope.values.set(IntegrationService, integrations);
    scope.values.set(SessionService, profiles);
    scope.values.set(ACTIVE_PROFILE, profiles);
    const store = scope.get(IntegrationSettingsStore);
    try {
      await act(async () => root.render(<Integrations t={t} services={{ integrationSettings: store, profiles, integrations }} />));
      await act(async () => host.querySelector('[data-guide-control="integration-generate"]').click());
      expect(integrations.createToken).not.toHaveBeenCalled();
      await act(async () => host.querySelector('.dialog-actions button:last-child').click());
      expect(integrations.createToken).toHaveBeenCalledWith('integration.token.client.name', 90, false);
      expect(host.querySelector('[data-guide-control="integration-generate"]').disabled).toBe(true);
      expect(host.innerHTML).toContain('AB-once');
      await act(async () => profiles.activeUserId.set('bob'));
      expect(host.innerHTML).not.toContain('AB-once');
      expect(integrations.loadSettings).toHaveBeenCalledTimes(2);
      expect(host.querySelector('[data-guide-control="integration-generate"]').disabled).toBe(false);
    } finally { scope.destroy(); }
  });

  it('keeps unsaved permissions and the active revision available after a conflict', async () => {
    const scope = new Injector();
    const profiles = { activeUserId: signal('alice'), activeUserIsAdmin: signal(false), activeUserIsOperator: signal(false) };
    const integrations = {
      absoluteBaseUrl: path => path,
      loadSettings: vi.fn(async () => ({
        baseUrl: '/api', maxBatchSize: 1, maxActiveTokens: 1, accessRevision: 42,
        tokens: [{ id: 'key', name: 'Client', accessMode: 'write' }]
      })),
      saveSettings: vi.fn().mockRejectedValue({ status: 409 })
    };
    scope.values.set(IntegrationService, integrations);
    scope.values.set(SessionService, profiles);
    scope.values.set(ACTIVE_PROFILE, profiles);
    const store = scope.get(IntegrationSettingsStore);
    const close = vi.fn();
    try {
      await act(async () => root.render(<Integrations t={t} close={close}
        services={{ integrationSettings: store, profiles, integrations }} />));
      await act(async () => host.querySelector('[aria-label="integration.access.write.open"]').click());
      await act(async () => {
        const slider = host.querySelector('[data-guide-field="integration-access-level"]');
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(slider, '3');
        slider.dispatchEvent(new Event('input', { bubbles: true }));
      });
      await act(async () => host.querySelector('[data-guide-field="integration-access-apply"]').click());
      expect(integrations.saveSettings).not.toHaveBeenCalled();
      await act(async () => host.querySelector('[data-guide-field="integration-access-save"]').click());
      expect(integrations.saveSettings).toHaveBeenCalledWith({
        accessRevision: 42, mcpAccess: 'blocked', clients: [{ id: 'key', accessMode: 'read' }]
      }, false);
      expect(close).not.toHaveBeenCalled();
      expect(host.querySelector('[role=alert]').textContent).toBe('integration.access.conflict');
      expect(store.dirty()).toBe(true);
    } finally { scope.destroy(); }
  });

  it('rejects duplicate OAuth parameters before querying the authorization service', async () => {
    history.replaceState(null, '', '?client_id=a&client_id=b');
    const api = { mcpAuthorization: vi.fn(), mcpConsent: vi.fn() };
    const close = vi.fn();
    await act(async () => root.render(<McpAuthorization services={{ integrations: api }} t={t} identity={() => 'user'} close={close}/>));
    expect(api.mcpAuthorization).not.toHaveBeenCalled();
    expect(host.querySelector('[role=alert]').textContent).toBe('mcp.authorization.failed');
    await act(async () => host.querySelector('.ui-popup__close').click());
    expect(close).toHaveBeenCalledOnce();
    expect(api.mcpConsent).not.toHaveBeenCalled();
    expect(authorizationRequest('?client_id=a&redirect_uri=https%3A%2F%2Fapp.example%2F&state=state'))
      .toMatchObject({ clientId: 'a', redirectUri: 'https://app.example/', state: 'state' });
  });

  it('disables consent for a blocked client even if the request itself was valid', async () => {
    const api = {
      mcpAuthorization: vi.fn(async () => ({ profileId: 'alice', accessMode: 'blocked' })),
      mcpConsent: vi.fn()
    };
    await act(async () => root.render(<McpAuthorization services={{ integrations: api }} t={t} identity={() => 'user'} />));
    const approve = host.querySelector('button.primary');
    expect(approve.disabled).toBe(true);
    await act(async () => approve.click());
    expect(api.mcpConsent).not.toHaveBeenCalled();
  });
});

describe('MCP authorization decisions', () => {
  const request = '?client_id=registered&scope=profile&state=return%20to%20app';
  const client = { profileId: 'alice', profileName: 'Alice', clientName: 'Calendar', accessMode: 'read' };
  let api, close, account;
  const render = () => act(async () => root.render(
    <McpAuthorization services={{ integrations: api }} t={t} identity={() => account} close={close}/>));
  const click = selector => act(async () => host.querySelector(selector).click());
  beforeEach(() => {
    account = 'account-a';
    history.replaceState(null, '', '/mcp/authorize' + request);
    api = { mcpAuthorization: vi.fn().mockResolvedValue(client), mcpConsent: vi.fn() };
    close = vi.fn();
  });

  it.each(['.ui-popup__close', '[data-guide-field="mcp-authorize-actions"] button:first-child'])(
    'declines the loaded request once when dismissed through %s', async selector => {
      const decision = Promise.withResolvers();
      api.mcpConsent.mockReturnValueOnce(decision.promise);
      await render();
      expect(host.querySelector('[data-guide-field="mcp-authorize-client"]').textContent).toBe('Calendar');
      const profile = host.querySelector('[data-guide-field="mcp-authorize-profile"]').textContent;
      expect(profile).toContain('Alice');
      expect(profile).toContain('mcp.base.profile');
      expect(host.querySelector('[data-guide-field="mcp-authorize-access"]').textContent)
        .toContain('integration.access.read.description');
      await click(selector);
      expect(api.mcpConsent).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ clientId: 'registered', scope: 'profile', state: 'return to app' }), false, 'alice');
      expect(host.querySelector('button.primary').disabled).toBe(true);
      expect(host.querySelector('.ui-popup__close')).toBeNull();
      await click('button.primary');
      expect(api.mcpConsent).toHaveBeenCalledOnce();
      await act(async () => decision.resolve({ url: '#declined' }));
      expect(location.hash).toBe('#declined');
      expect(close).not.toHaveBeenCalled();
    });

  it('lets the user retry a failed approval without losing the client or consent target', async () => {
    api.mcpConsent.mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce({ url: '#approved' });
    await render();
    await click('button.primary');
    expect(host.querySelector('[role=alert]').textContent).toBe('mcp.failed');
    expect(host.querySelector('button.primary').disabled).toBe(false);
    expect(location.hash).toBe('');
    await click('button.primary');
    expect(api.mcpConsent).toHaveBeenCalledTimes(2);
    expect(api.mcpConsent).toHaveBeenLastCalledWith(authorizationRequest(request), true, client.profileId);
    expect(host.querySelector('[role=alert]')).toBeNull();
    expect(location.hash).toBe('#approved');
  });

  it('discards late authorization and consent responses when the account changes', async () => {
    const pending = Promise.withResolvers();
    const decision = Promise.withResolvers();
    const next = { ...client, profileId: 'bob', profileName: 'Bob', groupName: 'Team' };
    api.mcpAuthorization.mockReturnValueOnce(pending.promise).mockResolvedValueOnce(next);
    api.mcpConsent.mockReturnValueOnce(decision.promise);
    await render();
    expect(host.querySelector('[role=status]').textContent).toBe('integration.loading');
    account = 'account-b';
    await render();
    await act(async () => pending.resolve(client));
    expect(host.textContent).toContain('Bob');
    expect(host.textContent).toContain('Team');
    expect(host.textContent).not.toContain('Alice');
    await click('button.primary');
    expect(api.mcpConsent).toHaveBeenCalledExactlyOnceWith(authorizationRequest(request), true, next.profileId);
    account = 'account-a';
    await render();
    await act(async () => decision.resolve({ url: '#wrong-account' }));
    expect(location.hash).toBe('');
    expect(host.textContent).toContain('Alice');
    expect(host.querySelector('button.primary').disabled).toBe(false);
  });

  it.each(['load', 'decision'])('ignores a stale authorization %s error after switching accounts', async stage => {
    const stale = Promise.withResolvers();
    if (stage === 'load') api.mcpAuthorization.mockReturnValueOnce(stale.promise);
    else api.mcpConsent.mockReturnValueOnce(stale.promise);
    await render();
    if (stage === 'decision') await click('button.primary');
    account = 'account-b';
    api.mcpAuthorization.mockResolvedValueOnce({ ...client, profileId: 'bob', profileName: 'Bob' });
    await render();
    await act(async () => stale.reject(new Error('Previous account')));
    expect(host.querySelector('[role=alert]')).toBeNull();
    expect(host.querySelector('[data-guide-field="mcp-authorize-profile"]').textContent).toContain('Bob');
    expect(host.querySelector('button.primary').disabled).toBe(false);
    expect(location.hash).toBe('');
  });

  it('closes on a failed authorization load without attempting a decision', async () => {
    api.mcpAuthorization.mockRejectedValueOnce(new Error('expired'));
    await render();
    expect(host.querySelector('[role=alert]').textContent).toBe('mcp.authorization.failed');
    expect(host.querySelector('button.primary')).toBeNull();
    await click('.ui-popup__close');
    expect(close).toHaveBeenCalledOnce();
    expect(api.mcpConsent).not.toHaveBeenCalled();
  });
});

describe('Profile draft persistence', () => {
  let user, current, save, props;
  beforeEach(() => {
    user = { id: 'alice', name: 'Alice', profileStatus: 'public', images: ['original.png'],
      about: 'Original bio', headline: 'Original headline', activities: { notifications: 1 } };
    current = user;
    save = vi.fn(async profile => profile);
    props = {
      user, identity: () => current.id, t, refreshUser: vi.fn(), close: vi.fn(),
      services: {
        profiles: {
          activeUserProfile: () => current, activeUserId: () => current.id,
          activeUserIsAdmin: () => false, activeUserIsOperator: () => false
        },
        users: { saveUserProfile: save }
      }
    };
  });
  const click = selector => act(async () => host.querySelector(selector).click());
  const edit = (name, value) => act(() => {
    const field = host.querySelector('[name="' + name + '"]');
    Object.getOwnPropertyDescriptor(Object.getPrototypeOf(field), 'value').set.call(field, value);
    field.dispatchEvent(new Event('input', { bubbles: true }));
  });
  const submit = '[data-guide-field="profile-save"]';

  it('preserves the latest visibility on partial updates and rejects an invalid form submit from the keyboard', async () => {
    expect(editedProfile(user, { name: 'Alice Smith', images: [] }).profileStatus).toBe(user.profileStatus);
    await act(async () => root.render(<Profile {...props}/>));
    edit('name', '   ');
    await act(async () => {
      host.querySelector('form').dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    });
    expect(save).not.toHaveBeenCalled();
    expect(props.close).not.toHaveBeenCalled();
  });

  it('shows the operator workspace label when the headline is cleared without saving it as profile content', async () => {
    props.services.profiles.activeUserIsOperator = () => true;
    await act(async () => root.render(<Profile {...props}/>));
    edit('headline', '');
    expect(host.textContent).toContain('operator.workspace.title');
    await click(submit);
    expect(save).toHaveBeenCalledWith(expect.objectContaining({ headline: '' }));
  });

  it('rejects blank names, keeps edited fields after a failed save and merges hidden changes before retry', async () => {
    save.mockRejectedValueOnce(new Error('offline'));
    await act(async () => root.render(<Profile {...props}/>));
    edit('name', '  ');
    expect(host.querySelector(submit).disabled).toBe(true);
    await click(submit);
    expect(save).not.toHaveBeenCalled();
    edit('name', '  Alice Brown  ');
    await click('[data-guide-field="profile-photo"]');
    await click('[data-guide-field="image-remove"]');
    await click('[aria-label="image.carousel.images"] .ui-popup__close');
    await click(submit);
    expect(host.querySelector('[role=alert]').textContent).toBe('profile.save.failed');
    expect(host.querySelector('[name=name]').value.trim()).toBe('Alice Brown');
    expect(user.images).toEqual(['original.png']);
    expect(props.close).not.toHaveBeenCalled();
    current = { ...user, headline: 'New headline', about: 'New bio', activities: { notifications: 7 } };
    await click(submit);
    expect(save).toHaveBeenLastCalledWith({ ...current, profileType: 'standard', name: 'Alice Brown', initials: 'AB', images: [] });
    expect(props.refreshUser).toHaveBeenCalledOnce();
    expect(props.close).toHaveBeenCalledOnce();
  });

  it.each(['operator', 'admin'])('edits the %s headline and about fields without replacing visibility', async role => {
    props.services.profiles.activeUserIsAdmin = () => role === 'admin';
    props.services.profiles.activeUserIsOperator = () => role === 'operator';
    await act(async () => root.render(<Profile {...props}/>));
    expect(host.querySelector('[data-guide-field="profile-visibility"]')).toBeNull();
    expect(host.querySelector('[data-guide-field="profile-type:trigger"]')).toBeNull();
    edit('headline', 'Operations');
    edit('about', 'Support');
    current = { ...user, profileType: 'host only', profileStatus: 'friends only' };
    await click(submit);
    expect(save).toHaveBeenCalledWith(expect.objectContaining({
      name: 'Alice', headline: 'Operations', about: 'Support', profileType: 'host only', profileStatus: 'friends only'
    }));
  });

  it('prevents submission and dismissal during image upload, then refuses a save to a different account', async () => {
    const upload = Promise.withResolvers();
    const uploadImage = vi.fn(() => upload.promise);
    await act(async () => root.render(<UiProvider imageUpload={{ uploadImage }}><Profile {...props}/></UiProvider>));
    await click('[data-guide-field="profile-photo"]');
    const field = host.querySelector('input[type=file]');
    Object.defineProperty(field, 'files', { value: [new File([], 'replacement.png')] });
    await act(async () => { field.dispatchEvent(new Event('change', { bubbles: true })); });
    expect(uploadImage).toHaveBeenCalledOnce();
    expect(host.querySelector(submit).disabled).toBe(true);
    expect(host.querySelector('.ui-popup__close')).toBeNull();
    await act(async () => document.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, key: 'Escape' })));
    expect(host.querySelector('[aria-label="image.carousel.images"]')).toBeTruthy();
    expect(props.close).not.toHaveBeenCalled();
    await click(submit);
    await act(async () => upload.resolve({ uploaded: true, imageUrl: 'new.png' }));
    await click('[aria-label="image.carousel.images"] .ui-popup__close');
    current = { ...user, id: 'bob' };
    await click(submit);
    expect(save).not.toHaveBeenCalled();
    expect(props.close).not.toHaveBeenCalled();
    expect(user.images).toEqual(['original.png']);
  });

  it('discards edits and image removals on cancel and reloads the original values on reopen', async () => {
    await act(async () => root.render(<Profile {...props}/>));
    edit('name', 'Unsaved name');
    await click('[data-guide-field="profile-photo"]');
    await click('[data-guide-field="image-remove"]');
    await click('[aria-label="image.carousel.images"] .ui-popup__close');
    await click('form .actions button[type=button]');
    expect(props.close).toHaveBeenCalledOnce();
    expect(save).not.toHaveBeenCalled();
    expect(user.name).toBe('Alice');
    expect(user.images).toEqual(['original.png']);
    await act(async () => root.render(null));
    await act(async () => root.render(<Profile {...props}/>));
    expect(host.querySelector('[name=name]').value).toBe('Alice');
    await click(submit);
    expect(save).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ name: 'Alice', images: ['original.png'] }));
  });

  it('ignores Escape and backdrop dismissal during save and restores dismissal after a failure', async () => {
    const pending = Promise.withResolvers();
    const onCancel = vi.fn();
    save.mockReturnValueOnce(pending.promise);
    await act(async () => root.render(<Profile {...props} onCancel={onCancel}/>));
    edit('name', 'Unsaved');
    await click(submit);
    const backdrop = host.querySelector('.ui-popup__backdrop');
    const escape = () => document.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, key: 'Escape' }));
    expect(backdrop.disabled).toBe(true);
    await act(async () => { backdrop.click(); escape(); });
    expect(onCancel).not.toHaveBeenCalled();
    expect(props.close).not.toHaveBeenCalled();
    await act(async () => pending.reject(new Error('Offline')));
    expect(backdrop.disabled).toBe(false);
    expect(host.querySelector('[name=name]').value).toBe('Unsaved');
    await act(async () => { escape(); });
    expect(onCancel).toHaveBeenCalledOnce();
    expect(props.close).not.toHaveBeenCalled();
  });

  it('isolates drafts and the completion of a pending save when another account opens the editor', async () => {
    const pending = Promise.withResolvers();
    save.mockReturnValueOnce(pending.promise);
    await act(async () => root.render(<Profile {...props}/>));
    edit('name', 'Alice edited');
    await click(submit);
    expect(host.querySelector(submit).disabled).toBe(true);
    current = { ...user, id: 'bob', name: 'Bob', images: [] };
    await act(async () => root.render(<Profile {...props} user={current}/>));
    expect(host.querySelector('[name=name]').value).toBe('Bob');
    expect(host.querySelector(submit).disabled).toBe(false);
    await act(async () => pending.resolve({ ...user, name: 'Alice edited' }));
    expect(props.refreshUser).not.toHaveBeenCalled();
    expect(props.close).not.toHaveBeenCalled();
    expect(host.querySelector('[role=alert]')).toBeNull();
    await click(submit);
    expect(save).toHaveBeenLastCalledWith(expect.objectContaining({ id: 'bob', name: 'Bob', images: [] }));
    expect(props.close).toHaveBeenCalledOnce();
  });

  it('cancels onboarding without publication and promotes the retained profile only on explicit save', async () => {
    current = { ...user, profileStatus: 'onboarding', deletedAtIso: '2026-10-11T00:00:00Z' };
    const onCancel = vi.fn(), onSaved = vi.fn();
    const view = <Profile {...props} user={current} onCancel={onCancel} onSaved={onSaved}/>;
    await act(async () => root.render(view));
    edit('name', 'Discard');
    await click('form .actions button[type=button]');
    expect(onCancel).toHaveBeenCalledOnce();
    expect(save).not.toHaveBeenCalled();
    await act(async () => root.render(null));
    await act(async () => root.render(view));
    expect(host.querySelector('[name=name]').value).toBe('Alice');
    await click(submit);
    expect(onSaved).toHaveBeenCalledWith(expect.objectContaining({ profileStatus: 'public', deletedAtIso: null }));
    expect(props.close).not.toHaveBeenCalled();
  });
});
