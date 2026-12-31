import React, { lazy, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { AppMenu, DeploymentBrand, Dialog, DialogStore, HeaderCard, Popup, usePollCoordinator, UiTaskScheduler } from '@fssrepository/myscoutee-components';
import { ProfileHeaderCardConverter } from '@shared/ui/converters/profile/profile-header-card.converter';
import { backendUnavailable } from '@shared/core/common/backend-connectivity';
import { workspacePath } from './runtime/router.js';
import { computed, useSignal } from './runtime/reactive.js';
import { DocumentPanel } from './Documents.jsx';
import { Guide } from './Guide.jsx';
import { Avatar } from './Avatar.jsx';
import { Profile, Chat, Notifications, NotificationsLauncher, Calls, Integrations, McpAuthorization } from './features/index.jsx';

const Operator = lazy(() => import('./Operator.jsx'));
const labels = {
  notifications: 'notifications', integrations: 'integrations',
  help: 'help', privacy: 'privacy', terms: 'terms', setup: 'app.setup.title',
  configuration: 'operator.action.configuration', updates: 'operator.action.updates'
};
const contexts = {
  setup: 'landing.setup', configuration: 'operator.configuration', updates: 'operator.updates',
  integrations: 'profile.integrations'
};

function useRealtime({ users, profiles, notificationCenter: center }, id) {
  const pollCoordinator = usePollCoordinator();
  useEffect(() => {
    if (!id) return;
    let cursor = null;
    const task = new UiTaskScheduler({
      intervalMs: () => users.realtimePollIntervalMs(),
      state: () => id, pollCoordinator, pollPriority: 'notification',
      task: async ({ signal }) => {
        const token = center.captureUnreadSyncToken();
        const update = await users.pollUserRealtimeSnapshot(id, cursor, signal);
        if (!update || signal?.aborted || profiles.activeUserId() !== id) return;
        cursor = update.cursor;
        const { chats, chat, notifications, contactRequestsPending, blockedCount } = update.counters;
        profiles.patchUserActivityCounters(id, {
          chats, chat,
          ...(contactRequestsPending == null ? {} : { contactRequestsPending }),
          ...(blockedCount == null ? {} : { blockedCount })
        });
        profiles.applyUserRealtimeNotificationDevices(id, update.notificationDevices);
        if (typeof notifications === 'number') center.applyRealtimeUnreadCount(token, notifications);
      }
    });
    task.restart({ immediate: true });
    return () => task.destroy();
  }, [users, profiles, center, id, pollCoordinator]);
}

function Setup({ services: { setup, privacy }, open, t }) {
  const [help, setHelp] = useState(false);
  useEffect(() => {
    setup.open();
    const refresh = () => setup.refreshPermissions();
    window.addEventListener('focus', refresh);
    return () => {
      window.removeEventListener('focus', refresh);
      setup.close();
    };
  }, [setup]);
  const location = useSignal(setup.locationSelected);
  const notifications = useSignal(setup.notificationsSelected);
  const busy = useSignal(setup.actionPending);
  const locationPending = useSignal(setup.locationPermissionPending);
  const notificationPending = useSignal(setup.notificationConfigurationPending);
  const notificationsConfigured = useMemo(() => computed(() => setup.messaging.notificationsConfigured), [setup]);
  const canNotify = useSignal(notificationsConfigured);
  const installed = useSignal(setup.pwa.installed);
  const install = useSignal(setup.pwa.installAvailable);
  const installPending = useSignal(setup.pwa.installActionPending);
  const error = useSignal(setup.error);
  const success = useSignal(setup.saveSucceeded);
  const version = useSignal(privacy.activeVersionLabel);
  const native = setup.pwa.nativeContainer;
  return <div className="stack" data-guide-surface="landing.setup">
    {!native && <section className="panel">
      <p>{t('app.setup.open.browser.help')}</p>
      <button onClick={() => setup.pwa.openInBrowser()}>{t('app.setup.open.browser')}</button>
    </section>}
    <section className="panel">
      <h3>{t('app.setup.permissions')}</h3>
      <p>{t('app.setup.permission.help')}</p>
      <label data-guide-field="location" className="row"><input type="checkbox" checked={location} disabled={busy || locationPending}
        onChange={() => setup.toggleLocation()}/>{t('app.setup.location')}</label>
      <label data-guide-field="notifications" className="row"><input type="checkbox" checked={notifications}
        disabled={busy || notificationPending || !canNotify}
        onChange={() => setup.toggleNotifications()}/>{t('app.setup.notifications')}</label>
      {success && <p role="status">{t('done')}</p>}
    </section>
    {!native && <section className="panel">
      <p>{t('app.setup.description')}</p>
      <button data-guide-field="install" disabled={!install || installPending || installed || busy}
        onClick={() => setup.install()}>{t('install.app')} {installed && t('done')}</button>
    </section>}
    <button data-guide-field="privacy" disabled={busy} onClick={() => open('privacy')}>{t('privacy')} {version}</button>
    <button data-guide-field="help" onClick={() => setHelp(true)}>{t('app.setup.help.title')}</button>
    {error && <p role="alert">{t(error)}</p>}
    {help && <Popup model={{ title: 'app.setup.help.title' }} onClose={() => setHelp(false)}>
      {['location', 'notifications', 'install', 'blocked', 'android', 'ios'].map(id =>
        (!native || id !== 'install') && <section key={id}>
          <h3>{t('app.setup.help.' + id + '.title')}</h3>
          <p>{t('app.setup.help.' + id + '.text')}</p>
        </section>)}
    </Popup>}
  </div>;
}

function OperatorHome({ services: { operator }, open }) {
  const update = useSignal(operator.deploymentUpdate);
  useEffect(() => { void operator.preloadDeploymentUpdate(); }, [operator]);
  return <AppMenu kind="inline" layout="row" onItemSelect={({ id }) => open(id)} items={[
    { id: 'updates', label: labels.updates, icon: 'system_update_alt', palette: 'teal', layout: 'big',
      counter: update?.updateAvailable ? 1 : null, detail: update?.updateAvailable ? 'operator.action.updates.available' : 'operator.action.updates.detail' },
    { id: 'configuration', label: labels.configuration, icon: 'tune', palette: 'blue', layout: 'big', detail: 'operator.action.configuration.detail' }
  ]}/>;
}

function Navigation({ props, pages, menu, setMenu, changePage, offline, disabled, unread }) {
  const { user, services, open, logout, t } = props;
  const [dialogs] = useState(() => new DialogStore());
  const logoutRequest = useRef(null);
  const trigger = useRef(null);
  const closeButton = useRef(null);
  useEffect(() => {
    if (menu) closeButton.current?.focus({ preventScroll: true });
  }, [menu]);
  function dismissMenu() {
    setMenu(false);
    trigger.current?.focus({ preventScroll: true });
  }
  useEffect(() => () => logoutRequest.current?.abort(), []);
  const enabled = useSignal(services.guide.enabled);
  const setupPalette = useSignal(services.setup.launcherPalette);
  const muted = useSignal(services.notificationCenter.muted);
  const member = !user.admin && !user.operator;
  const header = ProfileHeaderCardConverter.convert(user, {
    admin: !member,
    headline: user.operator ? user.headline?.trim() || t('operator.workspace.title') : undefined,
    showEdit: true, editAriaLabel: t(user.operator ? 'operator.profile.open' : 'profile.edit')
  });
  const confirm = (remove = false) => dialogs.open({
    title: remove ? 'delete.account.question' : 'logout.question', message: user.name,
    warningMessage: remove ? 'account.deletion.retention.warning' : undefined,
    cancelLabel: 'cancel', confirmLabel: remove ? 'delete' : 'logout', confirmTone: remove ? 'danger' : 'accent',
    failureMessage: remove ? 'account.delete.error' : 'account.logout.error',
    onConfirm: async () => {
      if (remove) {
        try { await services.users.deleteUser(user.id); }
        catch {
          dialogs.openInfo('account.delete.error', { title: 'delete.account', confirmLabel: 'ok', confirmTone: 'danger' });
          return;
        }
      } else {
        const request = new AbortController();
        logoutRequest.current = request;
        try {
          const result = await services.users.logoutUser(user.id, undefined, request.signal);
          if (request.signal.aborted) return;
          if (!result.submitted) {
            dialogs.openInfo(result.message ?? 'account.logout.error', {
              title: 'logout', confirmLabel: 'ok', confirmTone: 'neutral'
            });
            return;
          }
        } finally {
          logoutRequest.current = null;
        }
      }
      if (services.session.identity() === props.account) await logout(!remove);
    }
  });
  const image = user.images?.[0];
  return <>
    <button type="button" ref={trigger} className="base-account row" data-guide-field="member-avatar" aria-expanded={menu}
      onClick={() => setMenu(!menu)} aria-label={t('navigation')}>
      <Avatar avatar={user} src={image && services.imageUrls.variantUrl(image, 'small')}/>
      <span>{user.name}</span>
    </button>
    {menu && <>
      <button type="button" className="base-shade" tabIndex={-1} aria-label={t('close.menu')} onClick={dismissMenu}/>
      <aside className="base-navigation stack user-menu-panel open" data-guide-surface="navigation"
        onKeyDown={event => { if (event.key === 'Escape') dismissMenu(); }} aria-label={t('navigation')}>
        <div className="base-navigation-header">
          <HeaderCard editGuideField="navigation-profile" onEdit={() => open('profile')}
            model={user.operator ? { ...header, badgeLabel: 'OPERATOR', metaIcon: 'settings_input_component' } : header}/>
          <button type="button" ref={closeButton} data-guide-field="close" aria-label={t('close.menu')} onClick={dismissMenu}>×</button>
        </div>
        <AppMenu kind="inline" layout="row" items={[
          { id: 'notifications', label: 'notifications', icon: offline ? 'cloud_off' : muted || disabled ? 'notifications_off' : 'notifications',
            disabled, counter: unread ? { value: unread, max: 99 } : null },
          { id: 'explanations', label: 'explanations', kind: 'toggle', checked: enabled, icon: 'tips_and_updates' },
          { id: 'settings', label: 'settings', icon: 'settings', items: [
            ...(member ? [{ id: 'setup', label: 'install.app', icon: 'install_desktop', palette: setupPalette, surface: 'tinted' }] : []),
            { id: 'help', label: 'help', icon: 'help_outline' }, { id: 'privacy', label: 'privacy', icon: 'policy' },
            { id: 'terms', label: 'terms', icon: 'rule' },
            ...(member ? [{ id: 'delete', label: 'delete.account', icon: 'delete_forever', palette: 'danger' }] : []),
            { id: 'logout', label: 'logout', icon: 'logout' }
          ] }
        ]} onItemSelect={({ id }) => {
          if (id === 'explanations') services.guide.toggleEnabled();
          else if (id === 'delete' || id === 'logout') confirm(id === 'delete');
          else open(id);
        }}/>
        {member && <AppMenu kind="inline" layout="grid" items={[
          ...pages.map(item => item.menu),
          { id: 'chat', icon: 'chat', label: 'chats', palette: 'blue', counter: user.activities?.chats || null }
        ]} onItemSelect={({ id }) => changePage(id)}/>}
      </aside>
    </>}
    <Dialog store={dialogs}/>
  </>;
}

export default function Workspace(props) {
  const { services, options, path, route, t } = props;
  const { profiles, users, router, notificationCenter: center, runtime } = services;
  const user = useSignal(profiles.activeUserProfile);
  const [menu, setMenu] = useState(false);
  const [pages, setPages] = useState([]);
  const [error, setError] = useState('');
  const member = !user?.operator && !user?.admin;
  const online = useSignal(runtime.isOnline);
  const unavailable = useSignal(backendUnavailable);
  const offline = !online || unavailable;
  const missingLocation = useSignal(profiles.activeUserLocationMissing);
  const busy = useSignal(center.permissionActionPending);
  const disabled = offline || missingLocation || busy;
  const unread = useSignal(center.unreadCount);
  const attention = useSignal(center.attentionVisible);
  const params = useMemo(() => Object.fromEntries(new URL(route, location.origin).searchParams), [route]);
  const [updatesRoute, setUpdatesRoute] = useState(null);
  const requested = path === '/operator' && user?.operator && params.notificationTarget === 'updates';
  const fromNotification = requested || route === updatesRoute;
  const panel = fromNotification ? 'updates' : params.page;
  const [notificationOrigin, setNotificationOrigin] = useState(null);
  const overlay = notificationOrigin === route && !missingLocation;
  useEffect(() => {
    if (!overlay) setNotificationOrigin(null);
  }, [overlay]);
  useEffect(() => {
    if (!requested) {
      if (updatesRoute && route !== updatesRoute) setUpdatesRoute(null);
      return;
    }
    // The notification opens a transient panel. Back must not replay the request.
    const url = new URL(route, location.origin);
    url.searchParams.delete('notificationTarget');
    const target = url.pathname + url.search + url.hash;
    setMenu(false);
    setUpdatesRoute(target);
    void router.navigateByUrl(target, { replaceUrl: true });
  }, [requested, route, updatesRoute, router]);
  useEffect(() => {
    let current = true;
    if (member && options.loadMemberPages) {
      options.loadMemberPages().then(items => { if (current) setPages(items); })
        .catch(() => { if (current) setError('content.load.error.title'); });
    }
    return () => { current = false; };
  }, [member, options]);
  useEffect(() => {
    if (user) center.initialize(user.id, user.activities?.notifications, user.notificationPreferences?.muted);
  }, [user, center]);
  useEffect(() => () => center.reset(), [center]);
  useRealtime(services, user?.id);
  const open = useCallback((id, values = {}) => {
    setMenu(false);
    // Keep an active editor or chat mounted while the notification popup owns Back.
    if (id === 'notifications' && panel && panel !== 'notifications') {
      setNotificationOrigin(route);
      return;
    }
    setNotificationOrigin(null);
    const query = new URLSearchParams(values);
    if (id && id !== 'operator') query.set('page', id);
    void router.navigateByUrl(path + (query.size ? '?' + query : ''));
  }, [router, path, panel, route]);
  const changePage = useCallback(id => {
    const query = new URL(route, location.origin).searchParams;
    query.delete('page');
    query.delete('chatId');
    query.delete('chatRequests');
    open(id, query);
  }, [open, route]);
  const page = member ? pages.find(page => page.menu.id === panel) : null;
  const close = useCallback(() => {
    if (fromNotification) setUpdatesRoute(null);
    else if (page || (member && panel === 'chat')) changePage(null);
    else open(null);
  }, [fromNotification, page, member, panel, changePage, open]);
  const refreshUser = useCallback(() => users.peekCurrentUser(), [users]);
  const details = { ...props, user, open, close, refreshUser, panel, params };
  if (!user) return null;
  if (path === '/mcp/authorize') return <>
    <McpAuthorization {...details} close={() => router.navigateByUrl(workspacePath(user), { replaceUrl: true })}/>
    <Guide {...details} context="profile.mcp-authorization"/>
  </>;
  const Component = page?.component;
  let content = null;
  if (Component) content = <Component {...details}/>;
  else if (panel === 'integrations') content = <Integrations {...details}/>;
  else if (member && panel === 'setup') content = <Setup {...details}/>;
  else if (['privacy', 'help', 'terms'].includes(panel)) content = <DocumentPanel {...details} kind={panel}/>;
  else if (user.operator && ['configuration', 'updates'].includes(panel)) content = <Operator {...details}/>;
  const showNotifications = overlay || (!Component && panel === 'notifications' && !missingLocation);
  const guideContext = contexts[panel] || (Component ? 'home' : panel || 'home');
  return <main className="base-workspace" data-guide-surface="home">
    <header className="base-header">
      <DeploymentBrand />
      <Navigation props={details} {...{ menu, setMenu, pages, changePage, offline, disabled, unread }}/>
    </header>
    {error && <p role="alert">{t(error)}</p>}
    {user.operator && <section className="base-hero"><OperatorHome {...details}/></section>}
    <NotificationsLauncher {...details} {...{ attention, disabled, unread, offline }}/>
    {!Component && panel === 'profile' && <Profile {...details}/>}
    {!Component && member && panel === 'chat' && <Chat {...details}/>}
    {content && <Popup key={panel} history={false} onClose={close} model={{
      title: page?.menu.label || labels[panel], size: 'wide', height: 'full', headerTone: 'accent',
      bodyLayout: Component ? 'fill' : 'default',
      ...page?.popup?.(params, open)
    }}>{content}</Popup>}
    {showNotifications && <Popup history={overlay} onClose={overlay ? () => setNotificationOrigin(null) : close}
      model={{ title: labels.notifications, size: 'wide', height: 'full', headerTone: 'accent', bodyLayout: 'fill' }}>
      <Notifications {...details}/>
    </Popup>}
    <Guide {...details} context={menu ? 'navigation' : showNotifications ? 'notifications' : guideContext}/>
    {member && <Calls {...details}/>}
  </main>;
}
