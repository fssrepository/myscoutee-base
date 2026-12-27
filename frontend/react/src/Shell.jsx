import React, { lazy, Suspense, useCallback, useEffect, useState } from 'react';
import { AppMenu, DeploymentBrand, Dialog, DialogStore, Indicator, Popup, UiProvider } from '@fssrepository/myscoutee-components';
import { AppUtils } from '@shared/core/base/app-utils';
import { checkDemoLocation } from '@shared/ui/context/stores/app/demo-bootstrap-selector.store';
import { useSignal } from './runtime/reactive.js';
import { workspacePath } from './runtime/router.js';
import { DocumentPanel } from './Documents.jsx';
import { Entry } from './Entry.jsx';

const Workspace = lazy(() => import('./Workspace.jsx'));
const Profile = lazy(() => import('./features/index.jsx').then(module => ({ default: module.Profile })));
const workspacePaths = ['/home', '/admin', '/operator', '/mcp/authorize'];

function entryUrl(target) {
  const path = target.split(/[?#]/, 1)[0];
  if (workspacePaths.includes(path)) return '/entry?redirect=' + encodeURIComponent(target);
  return path === '/entry' ? target : '/entry';
}

export function destination(route, user) {
  const request = new URL(route, location.origin);
  const redirect = request.pathname === '/entry' ? request.searchParams.get('redirect') : route;
  const path = redirect?.split(/[?#]/, 1)[0];
  return path === '/mcp/authorize' || path === workspacePath(user) ? redirect : workspacePath(user);
}

export async function activate(services, account, isActive = () => true) {
  const { session, users, privacy } = services;
  const current = () => isActive() && account === session.identity();
  const login = await session.ensureSession();
  if (!login || !current()) return null;
  await services.seedDemo();
  if (!current()) return null;
  const user = users.peekCurrentUser() ?? await users.loadUserById(login.kind === 'demo' ? login.userId : undefined);
  if (!current()) return null;
  if (!user || ['blocked', 'inactive'].includes(user.profileStatus) ||
      (login.kind === 'demo' && login.userId !== user.id)) throw new Error('This account is not active.');
  if (user.profileStatus === 'deleted') {
    const deletedAt = Date.parse(user.deletedAtIso);
    if (Number.isFinite(deletedAt) && Date.now() - deletedAt > 30 * 86400000) {
      throw new Error('This account can no longer be reactivated.');
    }
    return { deleted: user };
  }
  if (!user.admin && !user.operator && login.kind === 'demo') {
    const eligibility = await checkDemoLocation(users, user.locationCoordinates);
    if (eligibility && !eligibility.eligible) throw new Error(eligibility.message || 'Unavailable in your country');
  }
  if (!current()) return null;
  if (user.profileStatus === 'onboarding') return { onboarding: user };
  const revision = await privacy.prepareOpen();
  if (!revision) throw new Error('Privacy content is not available right now.');
  if (!current()) return null;
  const sameProfile = () => current() && users.peekCurrentUser()?.id === user.id;
  let ready;
  try {
    const consent = await privacy.loadConsent(user.id, revision.id, revision.version);
    if (!sameProfile()) return null;
    ready = privacy.isPrivacyConsentCurrent(consent, revision) ||
      await privacy.syncAnonymousEntryConsent(user.id, revision);
  } catch (error) {
    if (!sameProfile()) return null;
    // Standalone MCP authorization must return through entry on a failed check.
    if (destination(services.router.url, user).split(/[?#]/, 1)[0] === '/mcp/authorize') throw error;
    return { consentUnavailable: true };
  }
  return sameProfile() ? { user, revision: privacy.revisionKey(revision), required: ready ? null : revision } : null;
}

function Reactivation({ services, t, logout, user, resume }) {
  const [dialogs] = useState(() => {
    const store = new DialogStore();
    store.open({
      title: 'reactivate.account.question', message: t('account.reactivation.message', { productName: services.deployment.branding().productName }),
      cancelLabel: 'cancel', confirmLabel: 'Reactivate', busyConfirmLabel: 'Reactivating...',
      allowBackdropClose: false, allowEscapeClose: false, onCancel: logout,
      failureMessage: 'account.reactivate.error',
      onConfirm: async () => {
        const previous = user.previousProfileStatus;
        const profileStatus = ['blocked', 'friends only', 'host only', 'inactive', 'public'].includes(previous) ? previous : 'public';
        const saved = await services.users.saveUserProfile({ ...user, profileStatus, previousProfileStatus: null, deletedAtIso: null });
        if (!saved) throw new Error('account.reactivate.error');
        resume();
      }
    });
    return store;
  });
  return <Dialog store={dialogs}/>;
}

function ActivationProgress({ services, path }) {
  const session = services.session.currentSession();
  if (!session || !['/', '/home'].includes(path)) return <Indicator kind="load-ring" state="loading"/>;
  // A protected media URL may still require a cookie that has not been restored.
  const cached = session.kind === 'demo' ? services.offlineCache.readUser(session.userId)?.user : null;
  const preview = session.kind === 'authenticated' ? session.avatarImageDataUrl
    : cached?.id === session.userId ? AppUtils.firstImageUrl(cached?.images) : '';
  return <header className="base-header" aria-busy="true">
    <DeploymentBrand/>
    <AppMenu kind="inline" layout="row" items={[{
      id: 'navigator-avatar', kind: 'action', layout: 'image', icon: 'schedule', disabled: true,
      imageUrl: AppUtils.mediaImageVariantUrl(preview, 'small'), ariaLabel: 'loading.profile', imageAlt: 'loading.profile',
      progress: { state: 'loading', shape: 'circle', durationMs: 3000 }
    }]}/>
  </header>;
}

function Guard(props) {
  const { account, services, logout, failed, route } = props;
  const [state, setState] = useState();
  const [retry, setRetry] = useState(0);
  const policy = useSignal(services.privacy.activeRevision);
  const activeRevision = policy && services.privacy.revisionKey(policy);
  const stale = state?.revision && activeRevision && state.revision !== activeRevision;
  const target = state?.user && !state.required ? destination(route, state.user) : route;
  useEffect(() => {
    if (stale) setRetry(value => value + 1);
    else if (target !== route) void services.router.navigateByUrl(target, { replaceUrl: true });
  }, [stale, target, route, services]);
  const resume = () => { setState(undefined); setRetry(value => value + 1); };
  useEffect(() => {
    let current = true;
    activate(services, account, () => current).then(result => {
      if (!current || account !== services.session.identity()) return;
      if (!result) { failed('entry.user.open.error', services.router.url); return; }
      setState(result);
    }).catch(error => {
      if (current && account === services.session.identity()) failed(error.message || 'entry.user.open.error', services.router.url);
    });
    return () => { current = false; };
  }, [account, services, retry, failed]);

  if (!state || stale || target !== route) return <ActivationProgress {...props}/>;
  if (state.consentUnavailable) return <main className="base-public">
    <p role="alert">{props.t('document.load.failed')}</p>
    <button className="primary" onClick={resume}>{props.t('try.again')}</button>
    <button onClick={() => logout()}>{props.t('logout')}</button>
  </main>;
  if (state.deleted) return <Reactivation {...props} user={state.deleted} resume={resume}/>;
  if (state.onboarding) return <Profile {...props} user={state.onboarding} onCancel={logout} onSaved={resume}
    close={logout} refreshUser={resume}/>;
  if (state.required) return <Popup history={false} model={{ title: 'privacy.document.title', size: 'wide', height: 'full', closeOnBackdrop: false }} onClose={logout}>
    <DocumentPanel {...props} kind="privacy" user={state.user} required initial={state.required} close={resume} />
  </Popup>;
  return <Workspace {...props} />;
}

export function Shell({ services, environment, options }) {
  const { session, router, i18n, profiles } = services;
  const revision = useSignal(i18n.revision);
  const t = useCallback((key, values) => values && typeof values === 'object'
    ? i18n.translateParams(key, values) : i18n.translate(key, values), [i18n, revision]);
  const branding = useSignal(services.deployment.branding);
  const account = useSignal(session.identity);
  const route = useSignal(router.route);
  const path = route.split(/[?#]/, 1)[0];
  const [message, setMessage] = useState('');
  const [entered, setEntered] = useState(false);
  const logout = useCallback(async (revoked = false, entry = '/entry') => {
    setEntered(false);
    profiles.setActiveUserId('');
    await session.logout({ sessionAlreadyRevoked: revoked === true });
    await router.navigateByUrl(entry, { replaceUrl: true });
  }, [profiles, router, session]);
  const failed = useCallback((message, target) => {
    setMessage(message);
    void logout(false, entryUrl(target));
  }, [logout]);
  const protectedRoute = workspacePaths.includes(path);
  useEffect(() => {
    if (!account) {
      setEntered(false);
      profiles.setActiveUserId('');
    }
    if (protectedRoute ? !account : !['/entry', '/privacy-policy', '/terms'].includes(path)) {
      void router.navigateByUrl(entryUrl(route), { replaceUrl: true });
    }
  }, [account, path, profiles, protectedRoute, route, router]);
  useEffect(() => {
    const sync = () => services.runtime.setOnlineState(navigator.onLine !== false);
    window.addEventListener('online', sync);
    window.addEventListener('offline', sync);
    return () => {
      window.removeEventListener('online', sync);
      window.removeEventListener('offline', sync);
    };
  }, [services]);
  const props = { account, services, environment, options, t, identity: session.identity, route, path, logout };
  const publicDoc = path === '/privacy-policy' ? 'privacy' : path === '/terms' ? 'terms' : null;
  return <UiProvider translate={t} branding={branding} imageUrls={services.imageUrls} imageUpload={services.media}>
    <div className="base-app">
      <Suspense fallback={<Indicator state="loading" kind="load-ring"/>}>
        {publicDoc ? <main className="base-public"><DocumentPanel key={publicDoc} {...props} kind={publicDoc}/></main> :
          account && (entered || protectedRoute || environment.activitiesDataSource === 'http')
            ? <Guard key={account} {...props} failed={failed}/>
            : <Entry {...props} message={message} onLogin={() => { setMessage(''); setEntered(true); }}/>}
      </Suspense>
    </div>
  </UiProvider>;
}
