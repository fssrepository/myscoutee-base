import { isNativeMobileContainer } from './native-container';
import { application } from '@platform/options';
import { reportBackendReadiness, reportFrontendAvailability } from './backend-connectivity';
import { environment } from '../../../../environments/environment';
import { configuredApiBaseUrl } from '../../../../environments/api-base-url';

// Resolve before importing App: storage keys and adapters
// must see the same environment for the whole lifetime of one page.
const FAILOVER_KEY = `${application.storagePrefix}.demo.failover`;
const HTTP_SESSION = `${application.storagePrefix}.http.session.v1`;
const LOCAL_SESSION = `${application.storagePrefix}.demo.session.v1`;
const LOCAL_ACTOR = `${application.storagePrefix}.demo.demo.active-user.v1`;
const LOCAL_SESSION_BEFORE = `${FAILOVER_KEY}.local-session-before`;
const PAIR_KEY = `${FAILOVER_KEY}.pair`;
const API_BASE = configuredApiBaseUrl(environment.apiBaseUrl);
let enabled = false;
let local = false;
let checking = false;
let started = false;
let statusEvents: EventSource | null = null;
let streamReady: boolean | null = null;
let streamDeadline: ReturnType<typeof setTimeout> | undefined;
let writes = 0;
let idsPromise: Promise<Map<string, string>> | null = null;

interface DemoSession { kind: 'demo'; userId: string; sessionId?: string; supportContext?: unknown; }
interface DemoPair { http: string; local: string; }

function readSession(key: string): DemoSession | null {
  try {
    const session = JSON.parse(localStorage.getItem(key) || 'null');
    return session?.kind === 'demo' && !session.supportContext && typeof session.userId === 'string'
      ? session : null;
  } catch { return null; }
}

export function demoSeedUserIds(): Promise<Map<string, string>> {
  if (application.demo) return idsPromise ??= application.demo.userIds();
  return idsPromise ??= import('../local/seed/data/users.json').then(({ default: users }) =>
    new Map(users.map(user => [user.id, user.id])));
}

function eligibleSession(): DemoSession | null {
  // Never substitute synthetic data for Firebase, operator or support sessions.
  return readSession(HTTP_SESSION);
}

async function backendReachable(verifyFrontend = false): Promise<boolean | null> {
  if (statusEvents && !verifyFrontend) return streamReady;
  let response: Response;
  try {
    const url = new URL(`${API_BASE.replace(/\/$/, '')}/runtime-status`, document.baseURI);
    response = await fetch(url, { cache: 'no-store', signal: AbortSignal.timeout(1000) });
  } catch {
    if (!statusEvents) {
      reportFrontendAvailability(false);
      reportBackendReadiness(false);
    }
    return false;
  }
  // A responding frontend can still report an unavailable API server.
  reportFrontendAvailability(true);
  if (verifyFrontend && statusEvents && streamReady !== null) return streamReady;
  try {
    const status = response.ok ? await response.json() : null;
    const serverTime = Date.parse(response.headers.get('Date') ?? '');
    const reachable = readyStatus(status, Number.isFinite(serverTime) ? serverTime : Date.now());
    if (reachable !== null) reportBackendReadiness(reachable);
    return reachable;
  } catch { return null; }
}

function readyStatus(status: { ready?: unknown; known?: unknown; checkedAt?: unknown } | null, now: number): boolean | null {
  if (!status || typeof status.ready !== 'boolean' || status.known === false) return null;
  const age = now / 1000 - Number(status?.checkedAt);
  if (!Number.isFinite(age) || age < -5 || age > 10) return null;
  return status.ready;
}

function initialBackendReady(): boolean {
  // Nginx embeds the same snapshot served by the poll endpoint in the HTML head.
  // No startup fetch/timer: absent, stale or unprocessed static HTML is not green.
  // The native wrapper serves its packaged index.html directly, so nginx's SSI
  // include stays literal. Treat that missing snapshot as unknown until the
  // existing runtime-status stream/poll reports the actual backend state.
  const runtimeStatus = document.getElementById('myscoutee-runtime-status');
  if (isNativeMobileContainer()
      && (!runtimeStatus || runtimeStatus.textContent?.includes('<!--# include'))) {
    reportFrontendAvailability(navigator.onLine !== false);
    return true;
  }
  let ready = false;
  try {
    const snapshot = JSON.parse(runtimeStatus?.textContent ?? 'null');
    reportFrontendAvailability(navigator.onLine !== false && snapshot !== null);
    ready = navigator.onLine !== false && readyStatus(snapshot, Date.now()) === true;
  } catch { reportFrontendAvailability(false); }
  reportBackendReadiness(ready);
  return ready;
}

export function landingPagePath(): string {
  const base = new URL(document.baseURI).pathname.replace(/\/$/, '');
  const path = location.pathname.replace(/\/$/, '');
  return path === base ? '/' : path.startsWith(`${base}/`) ? path.slice(base.length) : path;
}

export function isLandingPage(): boolean {
  const path = landingPagePath();
  return path === '/' || path === '/entry' || !!application.landingLanguage?.(path);
}

export function anonymousLanding(): boolean {
  // A retained real/operator/support session must never become a synthetic actor.
  return isLandingPage() && localStorage.getItem(HTTP_SESSION) === null;
}

function useLocalAdapters(): void {
  local = true;
  application.demo?.useLocal();
  Object.assign(environment, { activitiesDataSource: 'local', firebaseLoginEnabled: false,
    firebaseMessagingEnabled: false });
}

function safeToSwitch(): boolean {
  const path = location.pathname.replace(/\/$/, '');
  return (path === (application.demo?.homePath ?? '/home') || isLandingPage())
    && document.visibilityState === 'visible' && writes === 0
    && !document.querySelector('.ui-popup, .firebase-auth-overlay, .explanation-guide-overlay, .explanation-guide-loading')
    && !document.activeElement?.matches('input,textarea,[contenteditable="true"]');
}

function restoreLocalSession(): void {
  const before = localStorage.getItem(LOCAL_SESSION_BEFORE);
  if (before === null) return;
  const saved = JSON.parse(before) as { session: string | null; actor: string | null };
  for (const [key, value] of [[LOCAL_SESSION, saved.session], [LOCAL_ACTOR, saved.actor]]) {
    if (value === null) localStorage.removeItem(key!);
    else localStorage.setItem(key!, value!);
  }
  localStorage.removeItem(LOCAL_SESSION_BEFORE);
  localStorage.removeItem(PAIR_KEY);
}

export async function prepareDemoFailover(): Promise<void> {
  if (environment.activitiesDataSource !== 'http') return;
  enabled = true;
  local = false;
  // A demo chosen on the backend-free landing remains a local demo when its
  // workspace is reloaded. It has no paired HTTP login to restore.
  const localDemoPage = localStorage.getItem(HTTP_SESSION) === null && readSession(LOCAL_SESSION) !== null;
  if (anonymousLanding() || localDemoPage) {
    restoreLocalSession();
    if (!initialBackendReady()) useLocalAdapters();
    return;
  }
  const session = eligibleSession();
  const localId = session && (await demoSeedUserIds()).get(session.userId);
  if (!session || !localId) { restoreLocalSession(); return; }
  if (initialBackendReady()) { restoreLocalSession(); return; }

  let previousPair = localStorage.getItem(PAIR_KEY);
  if (previousPair && JSON.parse(previousPair).http !== session.userId) {
    restoreLocalSession();
    previousPair = null;
  }
  const pair: DemoPair = { http: session.userId, local: localId };
  // An explicit logout in the local demo must not immediately log it back in.
  if (previousPair && readSession(LOCAL_SESSION)?.userId !== localId) {
    enabled = false;
    localStorage.removeItem(HTTP_SESSION);
    restoreLocalSession();
    return;
  }
  if (!localStorage.getItem(LOCAL_SESSION_BEFORE)) {
    localStorage.setItem(LOCAL_SESSION_BEFORE, JSON.stringify({
      session: localStorage.getItem(LOCAL_SESSION), actor: localStorage.getItem(LOCAL_ACTOR)
    }));
  }
  localStorage.setItem(PAIR_KEY, JSON.stringify(pair));
  if (!previousPair) {
    localStorage.setItem(LOCAL_SESSION, JSON.stringify({ kind: 'demo', userId: localId,
      sessionId: `session:${crypto.randomUUID()}` }));
    localStorage.setItem(LOCAL_ACTOR, localId);
  }
  useLocalAdapters();
}

// An explicit local-demo logout ends its paired HTTP-demo login too. Otherwise
// a later local actor selection is mistaken for the old pair on page reload.
export function endDemoFailoverSession(): void {
  if (!enabled || !local) return;
  const pair = JSON.parse(localStorage.getItem(PAIR_KEY) || 'null') as DemoPair | null;
  if (!pair) return;
  if (eligibleSession()?.userId === pair.http) localStorage.removeItem(HTTP_SESSION);
  localStorage.removeItem(PAIR_KEY);
  localStorage.removeItem(LOCAL_SESSION_BEFORE);
}

export function demoFailoverEnabled(): boolean { return enabled; }
export function demoFailoverSeedWarmupNeeded(): boolean {
  return enabled && !local && eligibleSession() !== null;
}

export function prewarmDemoFailover(): void {
  if (!demoFailoverSeedWarmupNeeded()) return;
  void application.preloadDemo?.().catch(() => undefined);
}

export function demoFailoverLocalUser(): string | null {
  return enabled && local && eligibleSession() ? readSession(LOCAL_SESSION)?.userId ?? null : null;
}

export function trackDemoWrite(start: boolean): void {
  if (enabled) writes = Math.max(0, writes + (start ? 1 : -1));
}

export async function checkDemoFailover(): Promise<void> {
  if (!enabled || checking || document.visibilityState !== 'visible') return;
  checking = true;
  try {
    if (anonymousLanding()) {
      const reachable = await backendReachable();
      // Change adapters only at a fresh bootstrap, preserving their storage scopes.
      // An open form/popup defers the reload; the next poll retries after it closes.
      if (reachable === local && anonymousLanding() && safeToSwitch()) location.reload();
      return;
    }
    const session = eligibleSession();
    if (!session || !(await demoSeedUserIds()).has(session.userId)) return;
    if (local) {
      const pair = JSON.parse(localStorage.getItem(PAIR_KEY) || 'null') as DemoPair | null;
      if (pair?.http !== session.userId || readSession(LOCAL_SESSION)?.userId !== pair.local) return;
    }
    const reachable = await backendReachable();
    if (!local && reachable === false && safeToSwitch() && eligibleSession()?.userId === session.userId) {
      location.reload();
    }
  } finally { checking = false; }
}

export function startDemoFailover(): void {
  if (!enabled || started) return;
  started = true;
  streamReady = initialBackendReady();
  const url = new URL(`${API_BASE.replace(/\/$/, '')}/runtime-status/events`, document.baseURI);
  const connect = (): void => {
    const events = new EventSource(url.href);
    statusEvents = events;
    const setReady = (ready: boolean | null): void => {
      const changed = streamReady !== ready;
      streamReady = ready;
      // Unknown means a status refresh is in flight or stale; retain the last
      // confirmed state until a response actually reports ready or not ready.
      if (ready !== null) reportBackendReadiness(ready);
      // Stream reconnects are not evidence that the backend went down.
      if (changed && ready !== null) void checkDemoFailover();
    };
    const armDeadline = (): void => {
      clearTimeout(streamDeadline);
      streamDeadline = setTimeout(() => {
        events.close();
        setReady(null);
        connect();
      }, 45000);
    };
    const receive = (event: MessageEvent): void => {
      try {
        const value = JSON.parse(event.data);
        if (typeof value.ready !== 'boolean' || typeof value.known !== 'boolean') throw new Error('Invalid runtime status');
        armDeadline();
        reportFrontendAvailability(true);
        setReady(value.known ? value.ready : null);
      } catch { setReady(null); }
    };
    events.addEventListener('status', receive as EventListener);
    events.addEventListener('ping', receive as EventListener);
    events.onerror = () => {
      setReady(null);
      void backendReachable(true);
    };
    armDeadline();
  };
  connect();
  window.addEventListener('pagehide', () => { statusEvents?.close(); clearTimeout(streamDeadline); });
  window.addEventListener('pageshow', event => { if (event.persisted) connect(); });
  window.addEventListener('online', () => void backendReachable(true).then(() => checkDemoFailover()));
  window.addEventListener('offline', () => { reportFrontendAvailability(false); void checkDemoFailover(); });
  window.addEventListener('focus', () => void checkDemoFailover());
  document.addEventListener('visibilitychange', () => void checkDemoFailover());
  // This timer retries only local safe-to-switch decisions (e.g. a closed popup);
  // status comes from SSE, with no periodic HTTP status fetch.
  // The landing recovers in both directions. Active demo sessions keep the
  // existing recovery-on-natural-reload rule, so edits are never discarded.
  const schedule = (): void => {
    window.setTimeout(() => void checkDemoFailover().finally(schedule), 10000);
  };
  schedule();
}
