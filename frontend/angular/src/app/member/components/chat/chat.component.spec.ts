import { Component, Input, signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { ActivatedRoute, convertToParamMap } from '@angular/router';
import { BehaviorSubject, firstValueFrom } from 'rxjs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ACTIVE_PROFILE } from '@common/app/shared/core/base/application-services';
import { I18nService } from '@common/app/shared/core/base/services/localization/i18n.service';
import { ExplanationGuideService } from '@common/app/shared/core/base/services/help/explanation-guide.service';
import { DialogStore, OverlayNavigationStore, PopupComponent, provideUiTranslations } from '@fssrepository/myscoutee-components';
import { ContactsService } from '@common/app/shared/core/base/services/accounts/contacts.service';
import { ChatsService } from '@common/app/shared/core/base/services/chat/chats.service';
import { ChatCallService } from '@common/app/shared/core/base/services/chat/chat-call.service';
import type { ChatDTO, ChatMessageDto, ChatReadReceipt } from '@common/app/shared/core/contracts/chat/chat.interface';
import { AppRuntimeStore } from '@common/app/shared/ui/context/stores/app/app-runtime.store';
import { NotificationCenterStore } from '@common/app/shared/ui/context/stores/notification/notification-center.store';
import { UserProfileStore } from '@common/app/shared/ui/context/stores/profile/user-profile.store';
import { ChatMessageMenuConverter, type ChatMessageMenuContext } from '@common/app/shared/ui/converters/chat/chat-message-menu';
import { ChatCallPopupComponent } from '../../../shared/ui/components/chat-call-popup/chat-call-popup.component';
import { listDayLabel } from '@common/app/shared/ui/converters/list-day-label';
import { BlockedContactsPopupComponent } from '../../../shared/ui/components/blocked-contacts-popup/blocked-contacts-popup.component';
import { ChatRequestsPopupComponent } from '../../../shared/ui/components/chat-requests-popup/chat-requests-popup.component';
import { By } from '@angular/platform-browser';
import { ChatComponent } from './chat.component';

const me = { id: 'alice', initials: 'AC', gender: 'woman' as const };
const bob = { id: 'bob', initials: 'BC', gender: 'man' as const, name: 'Bob' };
const room: ChatDTO = {
  id: 'first', title: 'First', avatar: '', lastMessage: 'Hello', lastSenderId: bob.id,
  unread: 2, memberIds: [me.id, bob.id], members: [me, bob]
};
const other = { ...room, id: 'second', title: 'Second' };
const date = '2026-10-12T10:00:00Z';
const incoming: ChatMessageDto = {
  id: 'msg-1', text: 'Hello', senderAvatar: bob, sender: 'Bob', time: '10:00', sentAtIso: date, mine: false, readBy: []
};
const mine = { ...incoming, id: 'msg-2', senderAvatar: me, sender: 'Alice', mine: true, text: 'Hi' };
const receipt: ChatReadReceipt = {
  userId: me.id, userGender: me.gender, userInitials: me.initials, messageIds: [incoming.id], readAtIso: date, unread: 0
};
const first = { page: 0, pageSize: 10 };

// The test surface projects the actual list and composer without creating overlay history entries.
@Component({ selector: 'app-popup', template: '<ng-content />' })
class ChatTestSurface {
  @Input() model: unknown;
  @Input() zIndex = 0;
}

@Component({ selector: 'app-chat-call-popup', template: '' })
class ChatTestCallSurface { @Input() zIndex = 0; }

async function chat(renderTemplate: boolean | 'full' = false) {
  const params = new BehaviorSubject(convertToParamMap({}));
  const route = { queryParamMap: params, snapshot: { queryParamMap: params.value } };
  const disconnect = vi.fn();
  const api = {
    queryChatById: vi.fn(), leaveChat: vi.fn(), watchChatEvents: vi.fn().mockResolvedValue(disconnect),
    queryChatMessagesPage: vi.fn(), queryActivitiesChatPage: vi.fn(), markChatRead: vi.fn().mockResolvedValue(null),
    sendChatMessageWithAttachments: vi.fn(), updateChatMessage: vi.fn(), sendChatTyping: vi.fn().mockResolvedValue(undefined)
  };
  const calls = {
    bindChat: vi.fn().mockResolvedValue(undefined), show: vi.fn(), available: signal(false),
    supported: signal(false), error: signal(''), open: signal(false),
    tiles: signal([]), activeSpeakers: signal(new Set()), setVisibleVideoPeers: vi.fn()
  };
  const access = { blockedPage: vi.fn(), loadChatAccess: vi.fn(), changeChatAccess: vi.fn() };
  const activeUserProfile = signal({ ...me, name: 'Alice', activities: { contactRequestsPending: 2 } });
  const notices = { captureUnreadSyncToken: () => 'token', applyRealtimeUnreadCount: vi.fn() };
  const dialog = signal(false);
  const available = signal(true);
  TestBed.configureTestingModule({ providers: [
    { provide: ContactsService, useValue: access },
    { provide: ActivatedRoute, useValue: route }, { provide: ChatsService, useValue: api },
    { provide: AppRuntimeStore, useValue: { isDataSourceAvailable: available } },
    { provide: UserProfileStore, useValue: {
      activeUserId: () => me.id, activeUserProfile,
      patchUserActivityCounters: vi.fn(),
      userProfilesByUserId: signal({ [bob.id]: { ...bob, name: 'Robert' } })
    } },
    { provide: NotificationCenterStore, useValue: notices }, { provide: ChatCallService, useValue: calls },
    { provide: DialogStore, useValue: { dialog, open: vi.fn() } },
    { provide: ACTIVE_PROFILE, useExisting: UserProfileStore },
    { provide: OverlayNavigationStore, useValue: { register: () => Symbol(), unregister: vi.fn() } },
    { provide: ExplanationGuideService, useValue: { popupOpen: signal(false), registerContext: () => () => {} } },
    { provide: I18nService, useValue: { revision: signal(0), translate: (key: string) => key, translateParams: (key: string) => key } },
    provideUiTranslations(I18nService)
  ] });
  if (renderTemplate) {
    if (renderTemplate !== 'full') TestBed.overrideComponent(ChatComponent, {
      remove: { imports: [PopupComponent, ChatCallPopupComponent] },
      add: { imports: [ChatTestSurface, ChatTestCallSurface] }
    });
    api.queryActivitiesChatPage.mockResolvedValue({
      items: [{ ...room, channelType: 'contact', dateIso: date }, { ...other, dateIso: '2026-10-10T09:00:00Z', lastSenderId: 'unknown' }], total: 2
    });
    api.queryChatMessagesPage.mockResolvedValue({
      items: [{ ...mine, replyTo: { id: incoming.id, sender: 'Bob', text: 'Hello' } },
        { ...incoming, pinnedAtIso: date, readBy: [me] }], total: 2
    });
  } else {
    // Supply controllable list snapshots and watch events without starting list polling.
    TestBed.overrideComponent(ChatComponent, { set: { template: '', imports: [] } });
  }
  await TestBed.compileComponents();
  const fixture = TestBed.createComponent(ChatComponent);
  const view = fixture.componentInstance;
  fixture.detectChanges();
  const messages = new Map<string, ChatMessageDto>([[incoming.id, incoming], [mine.id, mine]]);
  const thread = {
    setMessages(rows: ChatMessageDto[]) {
      messages.clear();
      for (const row of rows) messages.set(row.id, row);
    },
    itemsSnapshot: vi.fn(() => [...messages.values()]),
    visibleItemByKey: vi.fn((id: string) => messages.get(id)),
    patchVisibleItemsByKey: vi.fn((ids: string[], patch: (message: ChatMessageDto) => ChatMessageDto) => {
      for (const id of new Set(ids)) {
        const message = messages.get(id);
        if (message) messages.set(id, patch(message));
      }
    }),
    closeMenu: vi.fn(), patchVisibleItemByKey: vi.fn(), reinsertVisibleItem: vi.fn(), refreshVisibleItems: vi.fn()
  };
  const channels = { patchVisibleItemByKey: vi.fn(), removeVisibleItemByIdentity: vi.fn() };
  if (!renderTemplate) Object.assign(view, { thread, channels });
  const action = (message: ChatMessageDto, name: ChatMessageMenuContext['action']) => {
    const item = ChatMessageMenuConverter.items(message).find(entry => entry.context?.action === name)!;
    view['onMenu']({ id: item.id, item, context: item.context, sourceEvent: new Event('click') });
  };
  const link = (chatId: string) => {
    params.next(convertToParamMap({ chatId }));
    fixture.detectChanges();
  };
  return { available, view, access, activeUserProfile, api, disconnect, calls, link, fixture, notices, thread, channels, dialog, action };
}

describe('Member chat', () => {
  // Exercise the compiled component before the isolated tests override its template.
  it('renders the typing user name or their initials for a member without a display name', async () => {
    const { view, api, fixture } = await chat('full');
    await view['open'](room);
    const receive = api.watchChatEvents.mock.calls[0][1];
    receive({ type: 'typing', typing: { userId: 'bob', typing: true, userName: 'Bob', userInitials: 'B' } });
    receive({ type: 'typing', typing: { userId: 'eve', typing: true, userName: '', userInitials: 'EV' } });
    fixture.detectChanges();
    const names = fixture.nativeElement.querySelector('.chat-typing-indicator-users').textContent;
    expect(names).toContain('Bob');
    expect(names).toContain('EV');
  });

  it('reinserts only the approved channel and forwards the list close action', async () => {
    const { view, channels } = await chat();
    const reinsertVisibleItem = vi.fn(), closed = vi.fn();
    Object.assign(channels, { reinsertVisibleItem });
    view.closed.subscribe(closed);
    view['onChatAvailable'](room);
    expect(reinsertVisibleItem).toHaveBeenCalledExactlyOnceWith(room);
    view['listPopupModel'].onClose!(new Event('close'));
    expect(closed).toHaveBeenCalledOnce();
  });

  it('opens the incoming view directly from a notification and leaves it for a channel link', async () => {
    const { view, api, fixture, link } = await chat();
    const route = TestBed.inject(ActivatedRoute);
    (route.queryParamMap as BehaviorSubject<ReturnType<typeof convertToParamMap>>)
      .next(convertToParamMap({ page: 'chat', chatRequests: 'incoming' }));
    fixture.detectChanges();
    expect(view['requestsOpen']).toBe(true);
    expect(api.queryActivitiesChatPage).not.toHaveBeenCalled();
    api.queryChatById.mockResolvedValue(room);
    link('first');
    expect(view['requestsOpen']).toBe(false);
  });

  it('leaves the selected channel only after confirmation and preserves the other row', async () => {
    const { api, access, fixture } = await chat('full');
    const host: HTMLElement = fixture.nativeElement;
    const channel = () => host.querySelector('[data-single-row-id="first"]');
    await vi.waitFor(() => {
      fixture.detectChanges();
      expect(channel()?.querySelector('[data-guide-field="card-actions"]')).toBeTruthy();
    });
    channel()!.querySelector<HTMLButtonElement>('[data-guide-field="card-actions"]')!.click();
    const leave = () => document.querySelector<HTMLButtonElement>('[data-guide-item="leaveResource"]');
    await vi.waitFor(() => {
      fixture.detectChanges();
      expect(leave()?.textContent).toContain('leave.resource');
    });
    leave()!.click();
    const confirm = vi.mocked(TestBed.inject(DialogStore).open).mock.calls[0][0];
    expect(confirm).toMatchObject({ message: 'confirmation.leave.chat' });
    expect(api.leaveChat).not.toHaveBeenCalled();
    api.leaveChat.mockResolvedValue({ chats: 1, chatCounters: { contacts: 1, all: 1 } });
    await confirm.onConfirm!('');
    expect(api.leaveChat).toHaveBeenCalledExactlyOnceWith('first');
    expect(access.changeChatAccess).not.toHaveBeenCalled();
    await vi.waitFor(() => {
      fixture.detectChanges();
      expect(channel()).toBeNull();
      expect(host.querySelector('[data-single-row-id="second"]')).not.toBeNull();
    });
  });

  it('blocks the direct peer by name and removes only that row after confirmation', async () => {
    const { access, fixture } = await chat('full');
    const host: HTMLElement = fixture.nativeElement;
    const channel = () => host.querySelector('[data-single-row-id="first"]');
    await vi.waitFor(() => {
      fixture.detectChanges();
      expect(channel()?.querySelector('[data-guide-field="card-actions"]')).toBeTruthy();
    });
    channel()!.querySelector<HTMLButtonElement>('[data-guide-field="card-actions"]')!.click();
    const block = () => document.querySelector<HTMLButtonElement>('[data-guide-item="blockUser"]');
    await vi.waitFor(() => {
      fixture.detectChanges();
      expect(block()?.textContent).toContain('contact.chat.block');
    });
    block()!.click();
    const confirm = vi.mocked(TestBed.inject(DialogStore).open).mock.calls[0][0];
    expect(confirm).toMatchObject({ title: 'Robert', message: 'contact.chat.block.message' });
    expect(access.changeChatAccess).not.toHaveBeenCalled();
    access.changeChatAccess.mockResolvedValue({ records: [], pendingCount: 2, blockedCount: 1 });
    await confirm.onConfirm!('');
    expect(access.changeChatAccess).toHaveBeenCalledWith('bob', 'block', undefined, undefined);
    await vi.waitFor(() => {
      fixture.detectChanges();
      expect(channel()).toBeNull();
      expect(host.querySelector('[data-single-row-id="second"]')).not.toBeNull();
    });
  });

  it('blocks only the named inviter and keeps the shared group on screen', async () => {
    const { view, access, channels } = await chat();
    const refreshVisibleItems = vi.fn().mockResolvedValue(undefined);
    Object.assign(channels, { refreshVisibleItems });
    const card = { id: 'shared', blockTarget: { id: 'bob', name: 'Robert', inviter: true } };
    view['onChannelAction']({ id: 'blockUser', context: { card }, item: { id: 'blockUser', label: 'Block' }, sourceEvent: new Event('click') });
    const opened = vi.mocked(TestBed.inject(DialogStore).open).mock.calls;
    expect(opened).toHaveLength(1);
    expect(opened[0][0]).toMatchObject({ title: 'Robert', message: 'contact.chat.block.inviter.message' });
    access.changeChatAccess.mockResolvedValue({ records: [], pendingCount: 0, blockedCount: 1 });
    await opened[0][0].onConfirm!('');
    expect(access.changeChatAccess).toHaveBeenCalledWith('bob', 'block', undefined, undefined);
    expect(channels.removeVisibleItemByIdentity).not.toHaveBeenCalled();
    expect(refreshVisibleItems).toHaveBeenCalledTimes(1);
  });

  it('opens the private blocked cards lazily with no profile or invite action', async () => {
    const { access, activeUserProfile, fixture, available } = await chat('full');
    const host: HTMLElement = fixture.nativeElement;
    activeUserProfile.update(user => ({ ...user, activities: { ...user.activities, blockedCount: 1 } }));
    const button = host.querySelector<HTMLButtonElement>('button[data-guide-control="chat-blocked"]')!;
    await vi.waitFor(() => {
      fixture.detectChanges();
      expect(button.textContent).toContain('1');
    });
    expect(access.blockedPage).not.toHaveBeenCalled();
    access.blockedPage.mockResolvedValue({
      items: [{ id: 'bob', name: 'Bob', city: 'Paris', initials: 'B' }], total: 1
    });
    button.click();
    await vi.waitFor(() => {
      fixture.detectChanges();
      expect(host.querySelector('app-blocked-contacts-popup app-image-card')?.textContent).toContain('Bob');
    });
    const card = host.querySelector('app-blocked-contacts-popup app-image-card')!;
    expect(card.textContent).toContain('Paris');
    expect(card.textContent).not.toContain('visibility');
    expect(card.textContent).not.toContain('add');
    expect(card.querySelector('app-menu-trigger')).not.toBeNull();
    card.querySelector<HTMLButtonElement>('app-menu-trigger button')!.click();
    const unblock = () => document.querySelector<HTMLButtonElement>('[data-guide-item="unblock"]');
    await vi.waitFor(() => {
      fixture.detectChanges();
      expect(unblock()?.textContent).toContain('contact.chat.unblock');
    });
    unblock()!.click();
    const confirm = vi.mocked(TestBed.inject(DialogStore).open).mock.calls[0][0];
    expect(confirm.message).toBe('Bob');
    access.changeChatAccess.mockResolvedValue({ records: [], pendingCount: 2, blockedCount: 0 });
    await confirm.onConfirm!('');
    expect(access.changeChatAccess).toHaveBeenCalledWith('bob', 'unblock', undefined, undefined);
    await vi.waitFor(() => {
      fixture.detectChanges();
      expect(host.querySelector('app-blocked-contacts-popup app-image-card')).toBeNull();
    });
    const popup: BlockedContactsPopupComponent = fixture.debugElement.query(By.directive(BlockedContactsPopupComponent)).componentInstance;
    available.set(false);
    expect((popup['config'].headerProgress!.state as () => string)()).toBe('inactive');
    access.blockedPage.mockResolvedValue({ items: [{ id: 'unknown' }], total: 1 });
    const result = await firstValueFrom(popup['loadPage'](first));
    expect(result.items[0].title).toBe('');
    const open = vi.mocked(TestBed.inject(DialogStore).open);
    const select = () => popup['onMenuSelect']({ id: 'unblock', context: { id: 'unknown' } } as Parameters<typeof popup['onMenuSelect']>[0]);
    popup.access.busy.set(true);
    select();
    expect(open).toHaveBeenCalledOnce();
    popup.access.busy.set(false);
    select();
    const pending = open.mock.calls.at(-1)![0];
    expect(pending.message).toBe('');
    const identity = vi.spyOn(popup.access, 'accountUserId').mockReturnValue('other');
    await pending.onConfirm!('');
    expect(access.changeChatAccess).toHaveBeenCalledOnce();
    identity.mockReturnValue(me.id);
    const remove = vi.spyOn(popup['list']!, 'removeVisibleItemByIdentity');
    const changing = pending.onConfirm!('');
    identity.mockReturnValue('other');
    await changing;
    expect(remove).not.toHaveBeenCalled();
    identity.mockRestore();
    popup['model'].onClose!(new Event('close'));
    expect(popup.access.blockedOpen()).toBe(false);
    expect(access.blockedPage).toHaveBeenCalledTimes(2);
    expect(access.loadChatAccess).not.toHaveBeenCalled();
  });

  it('lazily opens requests above the existing channel list and returns without a second channel read', async () => {
    const { api, access, fixture } = await chat('full');
    const host: HTMLElement = fixture.nativeElement;
    const channel = () => host.querySelector('[data-single-row-id="first"]');
    await vi.waitFor(() => {
      fixture.detectChanges();
      expect(channel()).not.toBeNull();
    });
    const firstChannel = channel();
    const reads = api.queryActivitiesChatPage.mock.calls.length;
    const button = host.querySelector<HTMLButtonElement>('button[data-guide-control="chat-requests"]')!;
    expect(button.textContent).toContain('contact.chat.requests');
    expect(button.textContent).toContain('pending_actions');
    expect(button.textContent).toContain('2');
    expect(button.hasAttribute('aria-pressed')).toBe(false);
    expect(access.loadChatAccess).not.toHaveBeenCalled();
    access.loadChatAccess.mockResolvedValue({ records: [
      { id: 'r1', requestedAtIso: date, requestedBy: 'bob', status: 'pending', contact: { userId: 'bob', name: 'Bob' } },
      { id: 'r2', requestedBy: 'alice', status: 'pending', contact: { userId: 'claire' } }
    ], contacts: [], pendingCount: 1 });
    button.click();
    await vi.waitFor(() => {
      fixture.detectChanges();
      expect(host.querySelector('app-chat-requests-popup [data-single-row-id="r1"]')?.textContent).toContain('Bob');
    });
    const sent = host.querySelector('app-chat-requests-popup [data-single-row-id="r1"] time');
    expect(sent?.getAttribute('datetime')).toBe(date);
    expect(sent?.textContent?.trim()).toBeTruthy();
    expect(host.querySelector('app-chat-requests-popup')?.textContent).toContain(listDayLabel(date));
    expect(host.querySelector('app-chat-requests-popup [data-single-row-id="r2"]')).toBeNull();
    expect(access.loadChatAccess).toHaveBeenCalledOnce();
    host.querySelector<HTMLButtonElement>('app-chat-requests-popup [data-guide-control="close"]')!.click();
    fixture.detectChanges();
    expect(host.querySelector('app-chat-requests-popup')).toBeNull();
    expect(channel()).toBe(firstChannel);
    expect(api.queryActivitiesChatPage).toHaveBeenCalledTimes(reads);
  });

  it.each(['accept', 'remove'])('applies %s to a private request and removes its row', async id => {
    const { access, fixture, available } = await chat('full');
    const host: HTMLElement = fixture.nativeElement;
    const request = { id: 'r1', requestedBy: 'bob', status: 'pending', contact: { userId: 'bob', name: 'Bob' } };
    access.loadChatAccess.mockResolvedValue({ records: [request], contacts: [], pendingCount: 1 });
    host.querySelector<HTMLButtonElement>('button[data-guide-control="chat-requests"]')!.click();
    await vi.waitFor(() => {
      fixture.detectChanges();
      expect(host.querySelector('app-chat-requests-popup [data-single-row-id="r1"]')).not.toBeNull();
    });
    const popup: ChatRequestsPopupComponent = fixture.debugElement.query(By.directive(ChatRequestsPopupComponent)).componentInstance;
    const approved = vi.fn();
    popup.approved.subscribe(approved);
    available.set(false);
    expect((popup['config'].headerProgress!.state as () => string)()).toBe('inactive');
    const card = { request, smartListKey: 'chat-request:r1' };
    popup['onMenuSelect']({ id, context: { card } } as Parameters<typeof popup['onMenuSelect']>[0]);
    const confirm = vi.mocked(TestBed.inject(DialogStore).open).mock.calls[0][0];
    access.changeChatAccess.mockResolvedValue({ records: [], pendingCount: 0, chat: id === 'accept' ? room : undefined });
    await confirm.onConfirm!('');
    expect(approved).toHaveBeenCalledTimes(id === 'accept' ? 1 : 0);
    fixture.detectChanges();
    expect(host.querySelector('app-chat-requests-popup [data-single-row-id="r1"]')).toBeNull();
  });

  it('passes invitation decisions to the event owner without changing private access', async () => {
    const { access, fixture } = await chat('full');
    const host: HTMLElement = fixture.nativeElement;
    const request = { id: 'r1', eventId: 'dinner', message: 'Dinner club', requestedBy: 'bob',
      status: 'pending', contact: { userId: 'bob', name: 'Bob' } };
    access.loadChatAccess.mockResolvedValue({ records: [request], contacts: [], pendingCount: 1 });
    host.querySelector<HTMLButtonElement>('button[data-guide-control="chat-requests"]')!.click();
    await vi.waitFor(() => {
      fixture.detectChanges();
      expect(host.querySelector('[data-single-row-id="r1"]')?.textContent).toContain('Dinner club');
    });
    const popup: ChatRequestsPopupComponent = fixture.debugElement.query(By.directive(ChatRequestsPopupComponent)).componentInstance;
    const decision = vi.fn();
    popup.invitationDecision.subscribe(decision);
    for (const id of ['accept', 'remove']) {
      popup['onMenuSelect']({ id, context: { card: { request } } } as Parameters<typeof popup['onMenuSelect']>[0]);
      expect(decision).toHaveBeenLastCalledWith({ eventId: 'dinner', title: 'Dinner club', accept: id === 'accept' });
    }
    popup['onMenuSelect']({ id: 'more', context: { card: { request } } } as Parameters<typeof popup['onMenuSelect']>[0]);
    expect(decision).toHaveBeenCalledTimes(2);
    popup['onMenuSelect']({ id: 'remove', context: { card: { request: { eventId: 'other' } } } } as Parameters<typeof popup['onMenuSelect']>[0]);
    expect(decision).toHaveBeenLastCalledWith({ eventId: 'other', title: '', accept: false });
    expect(access.changeChatAccess).not.toHaveBeenCalled();
  });

  it.each(['approved', 'rejected'])('updates the visible channels only for a remotely approved request (%s)', async status => {
    const { api, access, activeUserProfile, fixture } = await chat('full');
    const host: HTMLElement = fixture.nativeElement;
    const pending = (contactRequestsPending: number) => {
      activeUserProfile.update(user => ({ ...user, activities: { contactRequestsPending } }));
      fixture.detectChanges();
    };
    const row = () => host.querySelector('app-chat-requests-popup [data-single-row-id="r1"]');
    pending(0);
    access.loadChatAccess.mockResolvedValue({ records: [], contacts: [], pendingCount: 0 });
    host.querySelector<HTMLButtonElement>('button[data-guide-control="chat-requests"]')!.click();
    await vi.waitFor(() => {
      fixture.detectChanges();
      expect(host.querySelector('app-chat-requests-popup app-smart-list-empty-state')).not.toBeNull();
      expect(access.loadChatAccess).toHaveBeenCalledOnce();
    });
    const reads = api.queryActivitiesChatPage.mock.calls.length;
    const request = { id: 'r1', requestedBy: 'bob', status: 'pending', contact: { userId: 'bob', name: 'Bob' } };
    access.loadChatAccess.mockResolvedValueOnce({ records: [request], contacts: [], pendingCount: 1 });
    pending(1);
    await vi.waitFor(() => {
      fixture.detectChanges();
      expect(access.loadChatAccess).toHaveBeenCalledTimes(2);
      expect(row()?.textContent).toContain('Bob');
    });
    expect(api.queryActivitiesChatPage).toHaveBeenCalledTimes(reads);
    access.loadChatAccess.mockResolvedValueOnce({ records: [{ ...request, status }], contacts: [], pendingCount: 0 });
    api.queryActivitiesChatPage.mockResolvedValueOnce({
      items: [{ ...room, id: 'joined', dateIso: date }, { ...room, dateIso: date }, { ...other, dateIso: date }], total: 3
    });
    pending(0);
    await vi.waitFor(() => { fixture.detectChanges(); expect(row()).toBeNull(); });
    expect(access.loadChatAccess).toHaveBeenCalledTimes(3);
    const joined = () => host.querySelectorAll('[data-single-row-id="joined"]');
    await vi.waitFor(() => {
      fixture.detectChanges();
      expect(joined()).toHaveLength(status === 'approved' ? 1 : 0);
    });
    expect(api.queryActivitiesChatPage).toHaveBeenCalledTimes(reads + Number(status === 'approved'));
  });

  afterEach(() => {
    TestBed.resetTestingModule();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('shows the channels in the standard popup while the call panel is idle', async () => {
    const { fixture, api, calls } = await chat('full');
    const host: HTMLElement = fixture.nativeElement;
    await vi.waitFor(() => {
      fixture.detectChanges();
      expect(host.querySelector('app-popup [data-single-row-id="first"]')?.textContent).toContain('Robert');
    });
    expect(host.querySelector('app-chat-call-popup')).not.toBeNull();
    expect(calls.open()).toBe(false);
    expect(api.watchChatEvents).not.toHaveBeenCalled();
  });

  it('only opens the last requested chat, binds calls, and releases the subscription on destruction', async () => {
    const { view, api, calls, fixture, disconnect, link } = await chat();
    let finish!: (value: ChatDTO) => void;
    api.queryChatById.mockReturnValueOnce(new Promise(resolve => { finish = resolve; })).mockResolvedValueOnce(other);
    link(' first ');
    expect(api.queryChatById).toHaveBeenCalledWith(room.id);
    link(other.id);
    await vi.waitFor(() => expect(view['selected']()).toEqual(other));
    finish(room);
    await Promise.resolve();
    fixture.detectChanges();
    expect(api.watchChatEvents).toHaveBeenCalledExactlyOnceWith(other, expect.any(Function));
    expect(calls.bindChat).toHaveBeenLastCalledWith(other);
    expect(view['threadQuery']().filters.chatId).toBe(other.id);
    fixture.destroy();
    expect(disconnect).toHaveBeenCalledOnce();
    expect(calls.bindChat).toHaveBeenLastCalledWith(null);
  });

  it.each(['missing', 'failed'])('reports a %s chat link without starting a watch', async reason => {
    const { view, api, link } = await chat();
    if (reason === 'failed') api.queryChatById.mockRejectedValue(new Error('offline'));
    else api.queryChatById.mockResolvedValue(null);
    link('unknown');
    await vi.waitFor(() => expect(view['error']()).toBe('chat.unavailable'));
    expect(api.watchChatEvents).not.toHaveBeenCalled();
  });

  it('disposes late connections without replacing the active watch or reporting stale errors', async () => {
    const { view, api, disconnect } = await chat();
    let finish!: (stop: () => void) => void;
    const stale = vi.fn();
    api.watchChatEvents.mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
    const opening = view['open'](room);
    await view['open'](other);
    finish(stale);
    await opening;
    expect(stale).toHaveBeenCalledOnce();
    expect(disconnect).not.toHaveBeenCalled();
    api.watchChatEvents.mock.calls[0][1]({ type: 'error' });
    expect(view['error']()).toBe('');
    api.watchChatEvents.mockRejectedValueOnce(new Error('offline'));
    await view['open'](room);
    expect(disconnect).toHaveBeenCalledOnce();
    expect(view['error']()).toBe('chat.connection.failed');
  });

  it('pauses channel polling for a dialog or an open thread and forwards request cancellation', async () => {
    const { view, api, dialog } = await chat();
    const interval = view['listConfig'].pollIntervalMs;
    if (typeof interval !== 'function') throw new Error('Missing chat polling policy');
    expect(interval(first)).toBe(30000);
    dialog.set(true);
    expect(interval(first)).toBe(0);
    dialog.set(false);
    const signal = new AbortController().signal;
    api.queryActivitiesChatPage.mockResolvedValue({ items: [room], total: 1 });
    const load = view['loadChats'](first, { signal });
    expect(api.queryActivitiesChatPage).not.toHaveBeenCalled();
    expect((await firstValueFrom(load)).items).toEqual([room]);
    expect(api.queryActivitiesChatPage).toHaveBeenCalledWith(me.id, first, signal);
    await view['open'](room);
    expect(interval(first)).toBe(0);
    view['chatPopupModel']().onClose!(new Event('close'));
    expect(interval(first)).toBe(30000);
  });

  it('merges page read receipts and unread counters without duplicating readers', async () => {
    const { view, api, notices, channels } = await chat();
    await expect(firstValueFrom(view['loadMessages'](first))).rejects.toThrow('Chat unavailable');
    await view['open'](room);
    const read = { ...incoming, id: 'read', readBy: [me] };
    api.queryChatMessagesPage.mockResolvedValue({
      items: [incoming, read, mine], total: 3, notificationUnread: 4, readReceipt: { ...receipt, messageIds: [incoming.id, read.id] }
    });
    const page = await firstValueFrom(view['loadMessages'](first));
    expect(page.items.map(item => item.readBy.map(reader => reader.id))).toEqual([[me.id], [me.id], []]);
    expect(notices.applyRealtimeUnreadCount).toHaveBeenCalledExactlyOnceWith('token', 4);
    const [key, patch] = channels.patchVisibleItemByKey.mock.calls[0];
    expect(key).toBe(room.id);
    const updated = patch(room);
    expect(updated).toEqual({ ...room, unread: 0 });
    expect(patch(updated)).toBe(updated);
  });

  it('does not apply the previous room’s late page receipt to the newly opened channel', async () => {
    const { view, api, channels } = await chat();
    await view['open'](room);
    api.queryChatMessagesPage.mockResolvedValue({ items: [incoming], total: 1, readReceipt: receipt });
    const page = firstValueFrom(view['loadMessages'](first));
    await view['open'](other);
    expect((await page).items[0].readBy[0].id).toBe(me.id);
    expect(channels.patchVisibleItemByKey).not.toHaveBeenCalled();
  });

  it('batches only the referenced messages and updates the channel even when the rows are absent', async () => {
    const { view, api, channels, thread } = await chat();
    await view['open'](room);
    const receive = api.watchChatEvents.mock.calls[0][1];
    const ids = [mine.id, 'missing', incoming.id, mine.id];
    view['details'].set(mine);
    receive({ type: 'read', read: { ...receipt, messageIds: ids, userId: bob.id } });
    expect(thread.patchVisibleItemsByKey).toHaveBeenCalledExactlyOnceWith(ids, expect.any(Function));
    expect(thread.visibleItemByKey(incoming.id)?.readBy[0].id).toBe(bob.id);
    expect(view['details']()).toBe(thread.visibleItemByKey(mine.id));
    expect(view['details']()?.readBy).toHaveLength(1);
    expect(channels.patchVisibleItemByKey).not.toHaveBeenCalled();
    receive({ type: 'read', read: { ...receipt, messageIds: ['missing'], unread: 1 } });
    expect(channels.patchVisibleItemByKey).toHaveBeenCalledExactlyOnceWith(room.id, expect.any(Function));
    expect(channels.patchVisibleItemByKey.mock.calls[0][1](room).unread).toBe(1);
    expect(thread.itemsSnapshot).not.toHaveBeenCalled();
    receive({ type: 'ack', message: mine });
    expect(thread.reinsertVisibleItem).not.toHaveBeenCalled();
  });

  it('reserves the thread load error for the first page and clears it on a successful retry', async () => {
    const { view, api } = await chat();
    await view['open'](room);
    api.queryChatMessagesPage.mockRejectedValue(new Error('offline'));
    await expect(firstValueFrom(view['loadMessages']({ ...first, page: 1 }))).rejects.toThrow('offline');
    expect(view['loadError']()).toBeNull();
    await expect(firstValueFrom(view['loadMessages'](first))).rejects.toThrow('offline');
    expect(view['loadError']()).toBe('chat.unavailable');
    api.queryChatMessagesPage.mockResolvedValueOnce({ items: [], total: 0 });
    await firstValueFrom(view['loadMessages'](first));
    expect(view['loadError']()).toBeNull();
  });

  it('submits one reply at a time and reuses the same client ID on an unchanged retry', async () => {
    const { view, api, action, thread } = await chat();
    await view['open'](room);
    thread.setMessages([incoming]);
    action(incoming, 'reply');
    const reply = { id: incoming.id, sender: 'Bob', text: incoming.text };
    expect(view['replyTarget']()).toEqual(reply);
    view['draftChanged']('  Hi  ');
    api.sendChatMessageWithAttachments.mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce(mine);
    const pending = view['send']();
    expect(view['busy']()).toBe(true);
    await view['send']();
    await pending;
    expect(view['error']()).toBe('chat.send.failed');
    expect(view['draftText']()).toBe('Hi');
    const key = api.sendChatMessageWithAttachments.mock.calls[0][3];
    expect(key).toEqual(expect.any(String));
    await view['send']();
    expect(api.sendChatMessageWithAttachments).toHaveBeenCalledTimes(2);
    expect(api.sendChatMessageWithAttachments).toHaveBeenLastCalledWith(room, 'Hi', [], key, reply);
    expect(view['draft']()).toBe('');
    expect(view['replyTarget']()).toBeNull();
    expect(thread.reinsertVisibleItem).toHaveBeenCalledWith(mine, { totalDelta: 1 });
    expect(api.sendChatTyping).toHaveBeenLastCalledWith(room, false);
  });

  it('does not apply an old send result to a different conversation or erase its draft', async () => {
    const { view, api, thread } = await chat();
    await view['open'](room);
    let resolve!: (value: ChatMessageDto) => void;
    api.sendChatMessageWithAttachments.mockReturnValueOnce(new Promise(done => { resolve = done; }));
    view['draftChanged']('first');
    const pending = view['send']();
    await view['open'](other);
    view['draftChanged']('next');
    resolve(mine);
    await pending;
    expect(view['draft']()).toBe('next');
    expect(view['busy']()).toBe(false);
    expect(thread.patchVisibleItemByKey).not.toHaveBeenCalled();
  });

  it('switches reply to edit only for owned messages, replacing the visible item and detail together', async () => {
    const { view, api, action, thread } = await chat();
    await view['open'](room);
    view['selectMessage'](mine);
    expect(view['selectedMessageId']()).toBe(mine.id);
    view['selectMessage'](mine);
    expect(view['selectedMessageId']()).toBe('');
    view['edit'](incoming);
    expect(view['editing']()).toBeNull();
    view['reply'](mine);
    expect(view['replyTarget']()?.sender).toBe('yourself');
    action(mine, 'edit');
    expect(view['replyTarget']()).toBeNull();
    expect(view['draft']()).toBe(mine.text);
    view['cancelEdit']();
    expect(view['draft']()).toBe('');
    action(mine, 'edit');
    const edited = { ...mine, text: 'edited' };
    view['details'].set(mine);
    view['draftChanged']('edited');
    api.updateChatMessage.mockResolvedValue(edited);
    thread.patchVisibleItemByKey.mockReturnValue(true);
    await view['send']();
    expect(api.updateChatMessage).toHaveBeenCalledWith(room, mine.id, { text: 'edited' });
    expect(api.sendChatMessageWithAttachments).not.toHaveBeenCalled();
    expect(view['details']()).toEqual(edited);
    const [key, apply] = thread.patchVisibleItemByKey.mock.calls[0];
    expect(key).toBe(mine.id);
    expect(apply(mine)).toEqual(edited);
    expect(thread.reinsertVisibleItem).not.toHaveBeenCalled();
  });

  it('rejects stale menu actions and uses the latest pin and reaction state', async () => {
    const { view, api, thread, action } = await chat();
    await view['open'](room);
    thread.setMessages([{ ...mine, deletedAtIso: date }]);
    action(mine, 'unsend');
    action(incoming, 'reply');
    expect(view['replyTarget']()).toBeNull();
    expect(api.updateChatMessage).not.toHaveBeenCalled();
    const pinned = { ...mine, pinnedAtIso: date, reactions: [{
      userId: me.id, userGender: me.gender, userInitials: me.initials, userName: 'Alice', emoji: '👍', reactedAtIso: date
    }] };
    thread.setMessages([pinned, incoming]);
    api.updateChatMessage.mockResolvedValue(mine);
    view['onMenu']({
      id: 'unsend', item: { id: 'unsend' }, sourceEvent: new Event('click'),
      context: { menu: 'message-action', action: 'unsend', message: incoming }
    });
    expect(api.updateChatMessage).not.toHaveBeenCalled();
    action(mine, 'pin');
    expect(api.updateChatMessage).toHaveBeenCalledWith(room, mine.id, { pinned: false });
    await vi.waitFor(() => expect(view['busy']()).toBe(false));
    await view['react'](mine, '👍');
    expect(api.updateChatMessage).toHaveBeenLastCalledWith(room, mine.id, { reactionEmoji: null });
    await view['react'](mine, '❤️');
    expect(api.updateChatMessage).toHaveBeenLastCalledWith(room, mine.id, { reactionEmoji: '❤️' });
    expect(thread.visibleItemByKey).toHaveBeenCalledWith(mine.id);
    expect(thread.itemsSnapshot).not.toHaveBeenCalled();
    api.updateChatMessage.mockResolvedValueOnce(null);
    action(mine, 'unsend');
    expect(api.updateChatMessage).toHaveBeenLastCalledWith(room, mine.id, { deleted: true });
    await vi.waitFor(() => expect(view['error']()).toBe('chat.update.failed'));
  });

  it('resends a timed-out message using its original attachment and client ID', async () => {
    const { view, api, thread, action } = await chat();
    await view['open'](room);
    const failed: ChatMessageDto = { ...mine, deliveryState: 'timed-out', clientId: 'original',
      attachments: [{ id: 'file', title: 'photo', type: 'image' }] };
    thread.setMessages([failed]);
    api.sendChatMessageWithAttachments.mockResolvedValue(mine);
    action(failed, 'resend');
    await vi.waitFor(() => expect(view['busy']()).toBe(false));
    expect(api.sendChatMessageWithAttachments).toHaveBeenCalledExactlyOnceWith(
      room, mine.text, failed.attachments, 'original', undefined);
  });

  it('debounces local typing and removes stale remote indicators on timeout or disconnect', async () => {
    const { view, api, thread } = await chat();
    await view['open'](room);
    vi.useFakeTimers();
    const receive = api.watchChatEvents.mock.calls[0][1];
    view['draftChanged']('a');
    vi.advanceTimersByTime(900);
    view['draftChanged']('ab');
    vi.advanceTimersByTime(1799);
    expect(api.sendChatTyping).toHaveBeenCalledExactlyOnceWith(room, true);
    vi.advanceTimersByTime(1);
    expect(api.sendChatTyping).toHaveBeenLastCalledWith(room, false);
    const typing = (userId: string) => receive({ type: 'typing', typing: { userId, typing: true } });
    typing(me.id);
    expect(view['typing']()).toEqual([]);
    typing(bob.id);
    vi.advanceTimersByTime(2000);
    typing(bob.id);
    vi.advanceTimersByTime(3199);
    expect(view['typing']()).toHaveLength(1);
    vi.advanceTimersByTime(1);
    expect(view['typing']()).toHaveLength(0);
    typing(bob.id);
    receive({ type: 'disconnected' });
    expect(view['typing']()).toHaveLength(0);
    expect(view['connected']()).toBe(false);
    receive({ type: 'reconnected' });
    expect(view['connected']()).toBe(true);
    expect(thread.refreshVisibleItems).toHaveBeenCalledOnce();
  });

  it('retains the open details after its row scrolls out of the loaded thread', async () => {
    const { view, api } = await chat();
    expect(view['listConfig'].groupBy!(room, first)).toBe('Date unavailable');
    await view['open'](room);
    const previous = { ...mine, id: 'outside-window' };
    view['details'].set(previous);
    api.watchChatEvents.mock.calls[0][1]({ type: 'read', read: receipt });
    expect(view['details']()).toBe(previous);
  });

  it('deduplicates in-flight visible reads and only acknowledges live unread messages from others', async () => {
    const { view, api, channels, thread } = await chat();
    await view['open'](room);
    const receive = api.watchChatEvents.mock.calls[0][1];
    api.markChatRead.mockResolvedValueOnce(receipt);
    view['details'].set(incoming);
    view['visibleMessages']([incoming, mine, { ...incoming, id: 'gone', deletedAtIso: date },
      { ...incoming, id: 'seen', readBy: [me] }]);
    view['visibleMessages']([incoming]);
    expect(api.markChatRead).toHaveBeenCalledExactlyOnceWith(room, [incoming.id]);
    await vi.waitFor(() => expect(thread.patchVisibleItemsByKey).toHaveBeenCalledExactlyOnceWith([incoming.id], expect.any(Function)));
    expect(thread.visibleItemByKey(mine.id)).toBe(mine);
    expect(view['details']()?.readBy[0].id).toBe(me.id);
    receive({ type: 'read', read: { ...receipt, userId: bob.id } });
    expect(channels.patchVisibleItemByKey).toHaveBeenCalledOnce();
    receive({ type: 'ack', message: mine });
    receive({ type: 'message', message: { ...incoming, deletedAtIso: date } });
    expect(api.markChatRead).toHaveBeenCalledOnce();
    api.markChatRead.mockRejectedValueOnce(new Error('offline'));
    receive({ type: 'message', message: incoming });
    await vi.waitFor(() => expect(view['error']()).toBe('chat.read.failed'));
    view['visibleMessages']([incoming]);
    expect(api.markChatRead).toHaveBeenCalledTimes(3);
  });

  it('paginates members and pins in newest-first pin order while omitting deleted messages', async () => {
    const { view, thread, calls } = await chat();
    await view['open'](room);
    const members = await firstValueFrom(view['loadMembers']({ page: 1, pageSize: 1 }));
    expect(members).toMatchObject({ total: 2, items: [{ id: bob.id, row: { title: bob.name, avatarInitials: bob.initials } }] });
    const pins = [
      { ...incoming, pinnedAtIso: date }, { ...mine, pinnedAtIso: '2026-10-13T10:00:00Z' },
      { ...incoming, id: 'gone', pinnedAtIso: date, deletedAtIso: date }, { ...incoming, id: 'unmarked' }
    ];
    thread.setMessages(pins);
    expect(await firstValueFrom(view['loadPins']({ page: 0, pageSize: 1 }))).toEqual({ total: 2, items: [pins[1]] });
    const header = view['chatPopupModel'];
    expect(header().toolbarControls?.[0]).toMatchObject({ icon: 'phone_disabled', disabled: true });
    calls.available.set(true);
    calls.supported.set(true);
    expect(header().toolbarControls?.[0]).toMatchObject({ icon: 'call', disabled: false });
  });

  it('leaves shift-enter, composition and coarse pointer input alone, but sends on desktop enter', async () => {
    const { view, api } = await chat();
    await view['open'](room);
    let coarse = true;
    vi.stubGlobal('matchMedia', () => ({ matches: coarse }));
    const enter = (options?: KeyboardEventInit) => {
      const event = new KeyboardEvent('keydown', { key: 'Enter', cancelable: true, ...options });
      view['composerKey'](event);
      return event.defaultPrevented;
    };
    api.sendChatMessageWithAttachments.mockResolvedValue(mine);
    view['draftChanged']('Hi');
    expect(enter()).toBe(false);
    coarse = false;
    expect(enter({ shiftKey: true })).toBe(false);
    expect(enter({ isComposing: true })).toBe(false);
    expect(api.sendChatMessageWithAttachments).not.toHaveBeenCalled();
    expect(enter()).toBe(true);
    await vi.waitFor(() => expect(view['draft']()).toBe(''));
    expect(api.sendChatMessageWithAttachments).toHaveBeenCalledOnce();
  });

  it('renders the resolved channel sender, opens the conversation and follows reply links to the original bubble', async () => {
    vi.stubGlobal('CSS', { ...globalThis.CSS, escape: (id: string) => id });
    const { fixture, api, available } = await chat(true);
    const host: HTMLElement = fixture.nativeElement;
    const find = (selector: string) => host.querySelector<HTMLElement>(selector)!;
    await vi.waitFor(() => {
      fixture.detectChanges();
      expect(find('[data-single-row-id="first"]')?.textContent).toContain('Robert');
    });
    expect(find('[data-single-row-id="second"]')).not.toBeNull();
    find('[data-single-row-id="first"]').click();
    await vi.waitFor(() => {
      fixture.detectChanges();
      expect(find('.chat-message-reply-context')).not.toBeNull();
    });
    const target = find('[data-chat-message-id="msg-1"]');
    target.scrollIntoView = vi.fn();
    find('.chat-message-reply-context').click();
    expect(target.scrollIntoView).toHaveBeenCalledWith({ block: 'center', behavior: 'smooth' });
    expect(document.activeElement).toBe(target.querySelector('.chat-bubble'));
    find('[data-chat-message-id="msg-1"] .chat-bubble').click();
    fixture.detectChanges();
    expect(find('.chat-message-action-trigger')).not.toBeNull();
    const reactions = find('.chat-message-tools button:nth-child(2)');
    reactions.click();
    fixture.detectChanges();
    expect(find('.chat-quick-reactions')).not.toBeNull();
    reactions.click();
    fixture.detectChanges();
    expect(find('.chat-quick-reactions')).toBeNull();
    find('.chat-message-tools button').click();
    fixture.detectChanges();
    expect(find('.chat-reply-draft').textContent).toContain('Hello');
    find('.chat-reply-draft button').click();
    available.set(false);
    fixture.detectChanges();
    expect(find('.chat-reply-draft')).toBeNull();
    expect(api.markChatRead).not.toHaveBeenCalled();
  });

  it('expands the composer up to six lines and replaces only the trailing emoji token before sending', async () => {
    const { fixture, view, api } = await chat(true);
    await view['open'](room);
    fixture.detectChanges();
    await Promise.resolve();
    const host: HTMLElement = fixture.nativeElement;
    const field = host.querySelector('textarea')!;
    const type = (text: string) => {
      field.value = text;
      field.dispatchEvent(new Event('input', { bubbles: true }));
      fixture.detectChanges();
    };
    Object.defineProperty(field, 'scrollHeight', { value: 500 });
    const styles = getComputedStyle;
    vi.stubGlobal('getComputedStyle', (node: Element, pseudo?: string) =>
      node === field ? field.style : styles(node, pseudo));
    field.style.lineHeight = '24px';
    type('Hello :)');
    expect(field.style.height).toBe('144px');
    const suggestion = host.querySelector<HTMLButtonElement>('.chat-ascii-emoji-panel button')!;
    expect(suggestion.dispatchEvent(new MouseEvent('mousedown', { cancelable: true }))).toBe(false);
    suggestion.click();
    fixture.detectChanges();
    await Promise.resolve();
    expect(document.activeElement).toBe(field);
    expect(field.value).toBe('Hello 🙂');
    field.style.lineHeight = 'normal';
    type(' ');
    expect(field.style.height).toBe('120px');
    expect(api.sendChatTyping).toHaveBeenLastCalledWith(room, false);
    expect(host.querySelector<HTMLButtonElement>('.chat-send-btn')!.disabled).toBe(true);
    type('Hello again');
    api.sendChatMessageWithAttachments.mockResolvedValue(null);
    host.querySelector<HTMLButtonElement>('.chat-send-btn')!.click();
    await Promise.resolve();
    fixture.detectChanges();
    expect(view['error']()).toBe('chat.send.failed');
    expect(field.value).toBe('Hello again');
  });

  it('dispatches the call, participant and pin toolbar actions and clears the panels on close', async () => {
    const { view, calls } = await chat();
    expect(view['threadQuery']().filters.chatId).toBe('');
    expect(view['chatPopupModel']().title).toBe('');
    expect(await firstValueFrom(view['loadMembers'](first))).toEqual({ items: [], total: 0 });
    await view['open'](room);
    calls.available.set(true);
    calls.supported.set(true);
    const header = view['chatPopupModel']();
    const [action, menu] = header.toolbarControls!;
    if ('kind' in action || !('kind' in menu) || menu.kind !== 'menu') throw new Error('Missing chat toolbar');
    const sourceEvent = new MouseEvent('click');
    header.onAction!({ action: { ...action, id: 'retired' }, sourceEvent });
    header.onMenuSelect!({ control: menu, itemSelect: { id: 'retired', item: { id: 'retired' }, sourceEvent } });
    expect(calls.show).not.toHaveBeenCalled();
    expect(view['membersOpen']()).toBe(false);
    expect(view['pinsOpen']()).toBe(false);
    header.onAction!({ action, sourceEvent });
    expect(calls.show).toHaveBeenCalledOnce();
    for (const item of menu.items!) {
      header.onMenuSelect!({ control: menu, itemSelect: { id: item.id, item, sourceEvent } });
      if (item.id === 'chat-header-members') {
        expect(view['membersOpen']()).toBe(true);
        view['membersModel'].onClose!(sourceEvent);
        expect(view['membersOpen']()).toBe(false);
      } else {
        expect(view['pinsOpen']()).toBe(true);
        view['pinsModel'].onClose!(sourceEvent);
        expect(view['pinsOpen']()).toBe(false);
      }
    }
    const members = await firstValueFrom(view['loadMembers'](first));
    expect(members.items[0]).toMatchObject({ row: { title: me.initials } });
  });

  it('does not retry a stale timeout and retains a failed resend until the next successful attempt', async () => {
    const { view, api, action, thread } = await chat();
    await view['open'](room);
    const timedOut: ChatMessageDto = { ...mine, deliveryState: 'timed-out' };
    action(timedOut, 'resend');
    expect(api.sendChatMessageWithAttachments).not.toHaveBeenCalled();
    thread.setMessages([timedOut]);
    api.sendChatMessageWithAttachments.mockResolvedValueOnce(null).mockResolvedValueOnce(mine);
    action(timedOut, 'resend');
    expect(api.sendChatMessageWithAttachments).toHaveBeenCalledWith(room, mine.text, [], mine.id, undefined);
    await vi.waitFor(() => expect(view['error']()).toBe('chat.send.failed'));
    expect(thread.patchVisibleItemByKey).not.toHaveBeenCalled();
    action(timedOut, 'resend');
    await vi.waitFor(() => expect(view['busy']()).toBe(false));
    expect(view['error']()).toBe('');
    expect(thread.patchVisibleItemByKey).toHaveBeenCalledOnce();
  });

  it('ignores deleted messages and prevents an emoji menu from sending two mutations at once', async () => {
    const { view, api } = await chat();
    await view['open'](room);
    const removed = { ...incoming, deletedAtIso: date };
    view['selectMessage'](removed);
    view['reply'](removed);
    expect(view['selectedMessageId']()).toBe('');
    expect(view['replyTarget']()).toBeNull();
    const event = { id: 'emoji', item: { id: 'emoji' }, sourceEvent: new MouseEvent('click') };
    view['chooseEmoji'](incoming, event);
    expect(api.updateChatMessage).not.toHaveBeenCalled();
    api.updateChatMessage.mockResolvedValue(incoming);
    view['chooseEmoji'](incoming, { ...event, context: { emoji: '🙂' } });
    view['chooseEmoji'](incoming, { ...event, context: { emoji: '❤️' } });
    expect(api.updateChatMessage).toHaveBeenCalledExactlyOnceWith(room, incoming.id, { reactionEmoji: '🙂' });
    await vi.waitFor(() => expect(view['busy']()).toBe(false));
  });

  it('surfaces current transport failures and ignores rejected handshakes and read receipts after a room change', async () => {
    const { api, view, thread } = await chat();
    let failWatch!: (error: Error) => void;
    api.watchChatEvents.mockReturnValueOnce(new Promise((_, reject) => { failWatch = reject; }));
    const opening = view['open'](room);
    await view['open'](other);
    failWatch(new Error('Closed'));
    await opening;
    expect(view['error']()).toBe('');
    const receive = api.watchChatEvents.mock.calls[1][1];
    receive({ type: 'error' });
    expect(view['error']()).toBe('chat.update.failed');
    let failRead!: (error: Error) => void;
    api.markChatRead.mockReturnValueOnce(new Promise((_, reject) => { failRead = reject; }));
    view['visibleMessages']([incoming]);
    await view['open'](room);
    failRead(new Error('Disconnected'));
    await Promise.resolve();
    expect(view['error']()).toBe('');
    expect(thread.patchVisibleItemsByKey).not.toHaveBeenCalled();
  });

  it.each(['resend', 'react'] as const)('discards a successful %s after the user switches channels', async operation => {
    const { view, api, thread, action } = await chat();
    await view['open'](room);
    const stale: ChatMessageDto = { ...mine, deliveryState: 'timed-out' };
    thread.setMessages([stale]);
    let complete!: (value: ChatMessageDto) => void;
    const pending = new Promise<ChatMessageDto>(resolve => { complete = resolve; });
    if (operation === 'resend') {
      api.sendChatMessageWithAttachments.mockReturnValueOnce(pending);
      action(stale, 'resend');
    } else {
      api.updateChatMessage.mockReturnValueOnce(pending);
      void view['react'](stale, '🙂');
    }
    expect(view['busy']()).toBe(true);
    await view['open'](other);
    complete(mine);
    await vi.waitFor(() => expect(view['busy']()).toBe(false));
    expect(thread.patchVisibleItemByKey).not.toHaveBeenCalled();
    expect(thread.reinsertVisibleItem).not.toHaveBeenCalled();
    expect(view['selected']()?.id).toBe(other.id);
  });

  it('updates reader badges without opening details and leaves call events to call signaling', async () => {
    const { view, api, thread } = await chat();
    await view['open'](room);
    const receive = api.watchChatEvents.mock.calls[0][1];
    receive({ type: 'call', chatId: room.id, call: { kind: 'availability', available: true } });
    expect(view['error']()).toBe('');
    expect(thread.refreshVisibleItems).not.toHaveBeenCalled();
    receive({ type: 'read', read: receipt });
    expect(thread.patchVisibleItemsByKey).toHaveBeenCalledExactlyOnceWith([incoming.id], expect.any(Function));
    expect(thread.visibleItemByKey(incoming.id)?.readBy[0].id).toBe(me.id);
    expect(thread.itemsSnapshot).not.toHaveBeenCalled();
    expect(view['details']()).toBeNull();
  });

  it('handles a reconnect before the message list mounts and a draft event after closing', async () => {
    const { view, api, thread } = await chat();
    Object.assign(view, { thread: undefined });
    await view['open'](room);
    const receive = api.watchChatEvents.mock.calls[0][1];
    receive({ type: 'disconnected' });
    receive({ type: 'reconnected' });
    expect(view['connected']()).toBe(true);
    expect(thread.refreshVisibleItems).not.toHaveBeenCalled();
    expect(await firstValueFrom(view['loadPins'](first))).toEqual({ items: [], total: 0 });
    view['close']();
    view['draftChanged']('late input');
    view['resizeComposerTextarea']();
    expect(api.sendChatTyping).not.toHaveBeenCalled();
  });

  it('reflects incoming read receipts in the open message details without duplicating a reader', async () => {
    const { view, api, thread } = await chat();
    await view['open'](room);
    const receive = api.watchChatEvents.mock.calls[0][1];
    view['details'].set(incoming);
    receive({ type: 'read', read: receipt });
    const updated = view['details']()!;
    expect(updated.readBy.map(reader => reader.id)).toEqual([me.id]);
    receive({ type: 'read', read: receipt });
    expect(view['details']()).toBe(updated);
    expect(thread.visibleItemByKey(incoming.id)).toBe(updated);
  });

  it('keeps inspected details when their message has scrolled beyond the current read receipt page', async () => {
    const { view, api, thread } = await chat();
    await view['open'](room);
    const receive = api.watchChatEvents.mock.calls[0][1];
    view['details'].set(mine);
    thread.setMessages([{ ...incoming, readBy: [me] }]);
    receive({ type: 'read', read: receipt });
    expect(thread.visibleItemByKey(incoming.id)?.readBy).toEqual([me]);
    expect(view['details']()).toBe(mine);
    receive({ type: 'ack' });
    expect(thread.patchVisibleItemByKey).not.toHaveBeenCalled();
    expect(api.markChatRead).not.toHaveBeenCalled();
  });

  it.each(['send', 'resend', 'react'] as const)('leaves the next room intact after a rejected %s in the old room', async operation => {
    const { view, api, thread, action } = await chat();
    await view['open'](room);
    const timedOut: ChatMessageDto = { ...mine, deliveryState: 'timed-out' };
    thread.setMessages([timedOut]);
    let fail!: (reason: Error) => void;
    const pending = new Promise<ChatMessageDto>((_, reject) => { fail = reject; });
    if (operation === 'react') {
      api.updateChatMessage.mockReturnValueOnce(pending);
      void view['react'](timedOut, '🙂');
    } else {
      api.sendChatMessageWithAttachments.mockReturnValueOnce(pending);
      if (operation === 'resend') action(timedOut, 'resend');
      else {
        view['draftChanged']('First room');
        void view['send']();
      }
    }
    expect(view['busy']()).toBe(true);
    action(timedOut, 'reply');
    expect(view['replyTarget']()).toBeNull();
    await view['open'](other);
    view['draftChanged']('Second room');
    fail(new Error('Room closed'));
    await vi.waitFor(() => expect(view['busy']()).toBe(false));
    expect(view['error']()).toBe('');
    expect(view['draft']()).toBe('Second room');
    expect(thread.patchVisibleItemByKey).not.toHaveBeenCalled();
  });

  it('ignores a rejected deep link after a different conversation has opened', async () => {
    const { api, link, view } = await chat();
    let fail!: (reason: Error) => void;
    api.queryChatById.mockReturnValueOnce(new Promise((_, reject) => { fail = reject; })).mockResolvedValueOnce(other);
    link(room.id);
    link(other.id);
    await vi.waitFor(() => expect(view['selected']()?.id).toBe(other.id));
    fail(new Error('Gone'));
    await Promise.resolve();
    await Promise.resolve();
    expect(view['error']()).toBe('');
    expect(api.watchChatEvents).toHaveBeenCalledOnce();
  });

  it('skips read requests for a page of owned, deleted or previously acknowledged messages', async () => {
    const { api, view } = await chat();
    await view['open'](room);
    view['visibleMessages']([mine, { ...incoming, deletedAtIso: date }, { ...incoming, id: 'read', readBy: [me] }]);
    expect(api.markChatRead).not.toHaveBeenCalled();
  });

  it('handles a read receipt and incoming message before the thread is mounted', async () => {
    const { api, view } = await chat(true);
    await view['open'](room);
    const receive = api.watchChatEvents.mock.calls[0][1];
    receive({ type: 'read', read: receipt });
    receive({ type: 'message', message: incoming });
    expect(api.markChatRead).toHaveBeenCalledExactlyOnceWith(room, [incoming.id]);
    expect(view['error']()).toBe('');
  });

  it('renders reaction counts in first-seen order and shows the latest readers in the details panel', async () => {
    const { api, fixture, view } = await chat(true);
    const host: HTMLElement = fixture.nativeElement;
    const message = { ...incoming, editedAtIso: date, readBy: [me], reactions: [
      { userId: 'alice', userName: 'Alice', userGender: 'woman', userInitials: 'AL', emoji: '👍', reactedAtIso: date },
      { userId: 'bob', userName: 'Bob', userGender: 'man', userInitials: 'BO', emoji: '❤️', reactedAtIso: date },
      { userId: 'sam', userName: 'Sam', userGender: 'man', userInitials: 'SA', emoji: '👍', reactedAtIso: date }
    ] };
    api.queryChatMessagesPage.mockResolvedValueOnce({ items: [message], total: 1 });
    await view['open'](room);
    await vi.waitFor(() => {
      fixture.detectChanges();
      expect(host.querySelector('.chat-reaction-summary')).not.toBeNull();
    });
    const summary = host.querySelector<HTMLButtonElement>('.chat-reaction-summary')!;
    expect(Array.from(summary.querySelectorAll('span'), row => row.textContent?.trim())).toEqual(['👍 2', '❤️ 1']);
    expect(host.querySelector('.chat-edited-label')).not.toBeNull();
    summary.click();
    fixture.detectChanges();
    expect(host.querySelector('.chat-message-tools')).toBeNull();
    expect(Array.from(host.querySelectorAll('.chat-reaction-row strong'), name => name.textContent)).toEqual(['Alice', 'Bob', 'Sam']);
    const receive = api.watchChatEvents.mock.calls[0][1];
    receive({ type: 'read', read: { ...receipt, userId: bob.id, userInitials: bob.initials, userGender: bob.gender } });
    fixture.detectChanges();
    expect(view['details']()?.readBy.map(reader => reader.id)).toEqual([me.id, bob.id]);
    view['detailsModel'].onClose!(new Event('close'));
    fixture.detectChanges();
    expect(host.querySelector('.chat-reaction-list')).toBeNull();
  });

  it('removes the current reaction if its message scrolled beyond the loaded page', async () => {
    const { view, api, thread } = await chat();
    await view['open'](room);
    const message = { ...incoming, reactions: [{
      userId: me.id, userName: 'Alice', userGender: me.gender, userInitials: me.initials, emoji: '👍', reactedAtIso: date
    }] };
    thread.setMessages([]);
    api.updateChatMessage.mockResolvedValueOnce(incoming);
    await view['react'](message, '👍');
    expect(api.updateChatMessage).toHaveBeenCalledExactlyOnceWith(room, incoming.id, { reactionEmoji: null });
    expect(thread.reinsertVisibleItem).toHaveBeenCalledWith(incoming, { totalDelta: 1 });
  });
});
