import { listDayLabel } from '@shared/ui/converters/list-day-label';
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Dialog, FloatingLauncher, SmartList, SingleRow } from '@fssrepository/myscoutee-components';
import { backendUnavailable } from '@shared/core/common/backend-connectivity';
import { notificationSingleRowConverter as converter } from '@shared/ui/converters/notification/notification-single-row.converter';
import { useSignal } from '../runtime/reactive.js';

export function notificationSyncRequest({ filters, pageSize }, { knownItems, loadedTail }) {
  return {
    bucket: filters.bucket === 'new' ? 'new' : 'all', workspace: filters.workspace,
    limit: Math.max(1, Math.trunc(Number(pageSize) || 20)),
    knownItems: knownItems.map(({ id, revision }) => ({ id, revision: Math.max(1, Math.trunc(Number(revision) || 1)) })),
    loadedTail: loadedTail ? { id: loadedTail.id, createdAtIso: String(loadedTail.position) } : null
  };
}

function notificationList(store) {
  return {
    pageSize: 20, defaultView: 'list', defaultSort: 'createdAt', defaultDirection: 'desc',
    emptyLabel: 'notifications.empty.title', emptyDescription: 'notifications.empty.description',
    showStickyHeader: true, listLayout: 'card-grid', desktopColumns: 1, snapMode: 'mandatory',
    scrollPaddingTop: '2.6rem', headerProgress: { enabled: true, placement: 'inline', tone: 'accent' },
    pollIntervalMs: () => store.pollIntervalMs(),
    pollDelta: {
      revision: item => item.revision, position: item => item.createdAtIso,
      load: (query, snapshot, context) => store.sync(notificationSyncRequest(query, snapshot), context?.signal)
    },
    cacheable: { identity: item => item.id },
    sortable: { sortKey: item => [-(Date.parse(item.createdAtIso) || 0), item.id] },
    groupBy: item => listDayLabel(item.createdAtIso),
    showFirstGroupMarker: true,
    trackBy: (_index, item) => item.id
  };
}

export function NotificationsLauncher({ services, t, disabled, attention, unread, open, offline, panel }) {
  const { notificationCenter: store, profiles } = services;
  const [dismissed, setDismissed] = useState(false);
  const position = useSignal(store.dragPosition);
  const missingLocation = useSignal(profiles.activeUserLocationMissing);
  const muted = useSignal(store.muted);
  const visible = useSignal(store.isOpen);
  useEffect(() => { if (!offline) setDismissed(false); }, [offline]);
  if (missingLocation || muted || visible || !(attention || (offline && !dismissed))) return null;

  const label = unread > 0 ? t('notifications.open.count.aria', { count: unread }) : t('notifications.open.aria');
  return <div className="base-attention" data-popup-open={!!panel}>
    <FloatingLauncher trigger={{
      id: 'notification-attention', icon: offline ? 'cloud_off' : 'notifications_active',
      palette: offline ? 'offline' : 'violet', action: 'custom', hideLabel: true,
      counter: unread > 0 ? { value: unread, max: 99 } : null,
      ariaLabel: offline ? label + ' — ' + t('network.offline') : label
    }} position={position} onPositionChange={value => store.setDragPosition(value)}
    onDismissed={() => { store.dismissAttention(); setDismissed(true); }}
    onItemSelect={() => { if (!offline && !disabled) open('notifications'); }} />
  </div>;
}

export function Notifications(props) {
  const owner = useSignal(props.services.notificationCenter.activeUserId);
  return owner === props.user.id ? <NotificationList key={owner} {...props} /> : null;
}

function NotificationList({ services, t, environment, open, user }) {
  const { notificationCenter: store, i18n, runtime } = services;
  const bucket = useSignal(store.bucket);
  const unread = useSignal(store.unreadCount);
  const workspace = useSignal(store.workspace);
  const muted = useSignal(store.muted);
  const pending = useSignal(store.markReadPendingIds);
  const busy = useSignal(store.permissionActionPending);
  const available = useSignal(runtime.isDataSourceAvailable);
  const offline = useSignal(backendUnavailable);
  const unavailable = !available || (environment.activitiesDataSource === 'http' && offline);
  const disabled = unavailable || busy;
  const [confirm, setConfirm] = useState(null);
  const [failed, setFailed] = useState(false);
  const list = useRef(null);
  const query = useMemo(() => ({
    page: 0, pageSize: 20, sort: 'createdAt', direction: 'desc', filters: { bucket, workspace }
  }), [bucket, workspace]);
  const config = useMemo(() => notificationList(store), [store]);
  const loadPage = useCallback((query, context) => store.queryPage(query, context?.signal), [store]);
  useEffect(() => {
    store.open();
    return () => store.close();
  }, [store, user.id]);

  async function markRead(item) {
    if (item.readAtIso || store.isMarkReadPending(item.id)) return;
    setFailed(false);
    try {
      const updated = await store.markRead(item.id);
      if (user.id !== store.activeUserId() || workspace !== store.workspace()) return;
      if (store.bucket() === 'new') list.current?.removeVisibleItemByIdentity(item.id, { totalDelta: -1 });
      else list.current?.patchVisibleItem(item.id, () => updated);
    } catch { setFailed(true); }
  }

  function select(action, item) {
    if (action === 'markNotificationRead') return markRead(item);
    if (action !== converter.targetActionId(item)) return;
    if (action === 'openNotificationChat') return open('chat', { chatId: item.payload.chatId });
    if (action === 'openNotificationChatRequests' || action === 'openNotificationChats') {
      open('chat', action === 'openNotificationChatRequests' ? { chatRequests: 'incoming' } : {});
      return markRead(item);
    }
    const target = new URL(converter.roleTargetPath(item), location.origin);
    open('operator', Object.fromEntries(target.searchParams));
  }

  async function toggle() {
    if (disabled || !confirm) return;
    setFailed(false);
    try { await store.setMuted(confirm === 'mute'); setConfirm(null); }
    catch { setFailed(true); }
  }
  const action = muted ? 'unmute' : 'mute';
  const prefix = 'notifications.alerts.' + action;
  return <section className="notification-list" data-guide-surface="notifications">
    <div className="actions">
      {['new', 'all'].map(item => <button key={item} aria-pressed={bucket === item} onClick={() => store.setBucket(item)}>
        {t(item)} {item === 'new' && unread > 0 && <strong>{unread > 99 ? '99+' : unread}</strong>}
      </button>)}
      <button data-guide-field="notification-attention-toggle" disabled={disabled} aria-pressed={muted} aria-label={t(prefix + '.aria')}
        onClick={() => { setFailed(false); setConfirm(action); }}>{t(prefix + '.action')}</button>
    </div>
    <p role="status">{t(unread === 1 ? 'notifications.badge.single' : 'notifications.unread.count', { count: unread })}</p>
    {failed && !confirm && <p className="error" role="alert">{t('notifications.update.error.title')}</p>}
    {confirm && <Dialog dialog={{
      title: 'confirmation.' + confirm + '.notification.alerts',
      message: 'notifications.alerts.' + confirm + '.description',
      confirmLabel: 'notifications.alerts.' + confirm + '.action',
      confirmPalette: confirm === 'mute' ? 'warning' : 'violet', busy,
      errorMessage: failed || unavailable ? 'notifications.update.error.title' : null,
      onConfirm: toggle, onCancel: () => { setConfirm(null); setFailed(false); }
    }} />}
    <div className="notification-list" data-guide-field="notification-list">
      <SmartList ref={list} config={config} query={query} loadPage={loadPage}
        renderItem={item => <SingleRow card={converter.convert(item, {
          progressRing: pending.has(item.id), locale: i18n.currentLanguage(),
          translate: (key, fallback) => i18n.translate(key, fallback)
        })} onMenuSelect={action => select(action, item)} />} />
    </div>
  </section>;
}
