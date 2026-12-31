import { NgTemplateOutlet } from '@angular/common';
import { Component, EventEmitter, Input, Output, TemplateRef, signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { By } from '@angular/platform-browser';
import { firstValueFrom, type Observable } from 'rxjs';
import {
  OverlayNavigationStore, PopupComponent, SmartListComponent, provideUiTranslations, type PopupModel, type SmartListConfig
} from '@fssrepository/myscoutee-components';
import { ACTIVE_PROFILE } from '@common/app/shared/core/base/application-services';
import { ChatCallService } from '@common/app/shared/core/base/services/chat/chat-call.service';
import { ExplanationGuideService } from '@common/app/shared/core/base/services/help/explanation-guide.service';
import { I18nService } from '@common/app/shared/core/base/services/localization/i18n.service';
import { ChatCallPopupComponent } from './chat-call-popup.component';

// Project the actual call controls without creating browser history entries.
@Component({ selector: 'app-popup', template: '<ng-content />' })
class TestPopup {
  @Input() model!: PopupModel;
  @Input() zIndex = 0;
  @Output() closeRequested = new EventEmitter<Event>();
}

type Tile = ReturnType<ChatCallService['tiles']>[number];
interface Page { id: string; ids: string[]; peers: Tile[]; columns: number; }

// Render the participant template supplied by the call, independently of
// scrolling and browser geometry. Tests explicitly report the visible page.
@Component({
  selector: 'app-smart-list', imports: [NgTemplateOutlet],
  template: '@for (page of pages(); track page.id) { <ng-container *ngTemplateOutlet="itemTemplate; context: {$implicit: page}" /> }'
})
class ParticipantList {
  @Input() config!: SmartListConfig<Page>;
  @Input() itemTemplate!: TemplateRef<{ $implicit: Page }>;
  @Input() loadPage!: () => Observable<{ items: Page[]; total: number }>;
  @Output() viewportItemsChange = new EventEmitter<readonly Page[]>();
  readonly pages = signal<readonly Page[]>([]);
  readonly setCursorIndex = vi.fn();
  syncVisibleItems(pages: readonly Page[]): void { this.pages.set(pages); }
}

function stream(id: string): MediaStream {
  return { id } as MediaStream;
}

function peer(id: string, changes: Partial<Tile> = {}): Tile {
  return { id, name: id, initials: id.toUpperCase(), gender: undefined, imageUrl: null, error: undefined,
    stream: stream(id), video: true, cameraOn: true, allowsVideo: true, state: 'connected', mutedByAdmin: false, ...changes };
}

function setup(useRealControls = false, profileAvailable = true, mediaQueriesAvailable = true) {
  const call = {
    open: signal(false), available: signal(false), status: signal('incoming'), title: signal('Trail group'),
    tiles: signal<Tile[]>([]), localStream: signal<MediaStream | null>(null),
    muted: signal(false), adminMuted: signal(false), cameraPending: signal(false), cameraOff: signal(false),
    speakerMuted: signal(false), peerMuted: signal<Record<string, boolean>>({}),
    volume: signal(80), peerVolumes: signal<Record<string, number>>({}),
    playbackVolume: vi.fn((id: string) => id === 'alex' ? 0.4 : 0.8),
    coordinator: signal(''), isSelfCoordinator: signal(false), canModerate: signal(false),
    activeSpeakers: signal(new Set<string>()), audioLevels: signal<Record<string, number[]>>({}),
    error: signal<string | null>(null), notice: signal<string | null>(null),
    join: vi.fn(), decline: vi.fn(), close: vi.fn(), setVisibleVideoPeers: vi.fn(),
    toggleMute: vi.fn(), toggleCamera: vi.fn(), togglePeerMute: vi.fn(), toggleReceivingVideo: vi.fn(),
    moderate: vi.fn(), setVolume: vi.fn(), resumeAudio: vi.fn()
  };
  const disconnect = vi.fn(), observe = vi.fn();
  let resize!: (entries: { contentRect: { width: number; height: number } }[]) => void;
  vi.stubGlobal('ResizeObserver', class {
    constructor(callback: typeof resize) { resize = callback; }
    observe = observe;
    unobserve = vi.fn();
    disconnect = disconnect;
  });
  const media = { matches: true, addEventListener: vi.fn(), removeEventListener: vi.fn() };
  vi.stubGlobal('matchMedia', mediaQueriesAvailable ? () => media : undefined);
  const releaseCall = vi.fn(), releaseVolume = vi.fn();
  const registerContext = vi.fn((key: string) => key === 'chat.call' ? releaseCall : releaseVolume);
  const language = signal('en');
  const profile = signal({ initials: 'AM', gender: 'man', images: [] as string[] });
  TestBed.configureTestingModule({
    imports: [ChatCallPopupComponent],
    providers: [
      provideUiTranslations(I18nService),
      { provide: OverlayNavigationStore, useValue: { register: () => Symbol(), unregister: vi.fn() } },
      { provide: ChatCallService, useValue: call },
      { provide: ACTIVE_PROFILE, useValue: { activeUserProfile: profileAvailable ? profile : () => null } },
      { provide: I18nService, useValue: { revision: language, currentLanguage: language,
        translate: (key: string) => language() + '-' + key } },
      { provide: ExplanationGuideService, useValue: { registerContext, popupOpen: signal(false) } }
    ]
  });
  if (!useRealControls) TestBed.overrideComponent(ChatCallPopupComponent, {
    remove: { imports: [PopupComponent, SmartListComponent] },
    add: { imports: [TestPopup, ParticipantList] }
  });
  const fixture = TestBed.createComponent(ChatCallPopupComponent);
  const host = fixture.nativeElement as HTMLElement;
  const update = () => fixture.detectChanges();
  const button = (selector: string) => host.querySelector<HTMLButtonElement>(selector)!;
  const click = (selector: string) => { button(selector).click(); update(); };
  const popup = (index = 0) => fixture.debugElement.queryAll(By.directive(TestPopup))[index].componentInstance as TestPopup;
  const list = () => fixture.debugElement.query(By.directive(ParticipantList)).componentInstance as ParticipantList;
  function show(tiles: Tile[] = [], status = 'active') {
    call.tiles.set(tiles);
    call.status.set(status);
    call.open.set(true);
    update();
  }
  update();
  return { call, host, fixture, button, click, popup, list, update, show, registerContext, releaseCall, releaseVolume,
    language, profile, observe, disconnect, media, resize: (width: number, height: number) => {
      resize([{ contentRect: { width, height } }]); update();
    } };
}

describe('Chat call popup', () => {
  const hasSrcObject = 'srcObject' in HTMLMediaElement.prototype;
  beforeEach(() => {
    if (!hasSrcObject) Object.defineProperty(HTMLMediaElement.prototype, 'srcObject', {
      value: null, configurable: true, writable: true
    });
    vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue(undefined);
  });
  afterEach(() => {
    TestBed.resetTestingModule();
    if (!hasSrcObject) Reflect.deleteProperty(HTMLMediaElement.prototype, 'srcObject');
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('resumes the audio context before peer media has mounted', async () => {
    const { call } = setup();
    const pending = TestBed.createComponent(ChatCallPopupComponent);
    await pending.componentInstance['enableAudio']();
    expect(call.resumeAudio).toHaveBeenCalledOnce();
    expect(pending.componentInstance['audioBlocked']()).toBe(false);
  });

  it('shows the incoming and active controls in the full popup, including per-peer volume and camera choices', () => {
    const { call, show, update, click, host, button } = setup(true);
    call.available.set(true);
    const remote = peer('sam');
    show([remote], 'incoming');
    expect(host.querySelector('[data-chat-call]')?.getAttribute('data-call-state')).toBe('incoming');
    click('[data-call-accept]');
    expect(call.join).toHaveBeenCalledWith(false);
    click('[data-call-decline]');
    expect(call.decline).toHaveBeenCalledOnce();
    call.status.set('active');
    call.localStream.set(stream('local'));
    call.peerVolumes.set({ sam: 35 });
    update();
    expect(host.querySelector('[data-call-accept]')).toBeNull();
    click('[data-call-mute]');
    expect(call.toggleMute).toHaveBeenCalledOnce();
    click('[data-call-camera]');
    call.cameraOff.set(true);
    call.muted.set(true);
    click('[data-call-volume-button]');
    expect(button('[data-call-volume-button]').getAttribute('aria-expanded')).toBe('true');
    // The nested popup re-parents its surface under the document body.
    const panel = document.querySelector<HTMLElement>('.call-volumes')!;
    const press = (selector: string) => { panel.querySelector<HTMLButtonElement>(selector)!.click(); update(); };
    const master = panel.querySelector<HTMLInputElement>('[data-call-volume]')!;
    const participant = panel.querySelector<HTMLInputElement>('[data-call-peer-volume=sam]')!;
    expect(master.value).toBe('80');
    expect(participant.value).toBe('35');
    master.value = '10';
    participant.value = '70';
    master.dispatchEvent(new Event('input'));
    participant.dispatchEvent(new Event('input'));
    expect(call.setVolume.mock.calls).toEqual([[10, undefined], [70, 'sam']]);
    press('[data-call-volume-camera]');
    expect(call.toggleCamera).toHaveBeenCalledTimes(2);
    press('[data-call-peer-mute=sam]');
    expect(call.togglePeerMute).toHaveBeenCalledWith('sam');
    press('[data-call-peer-receive-video=sam]');
    expect(call.toggleReceivingVideo).toHaveBeenCalledWith('sam');
    press('[data-call-speaker]');
    expect(host.querySelector('audio')!.muted).toBe(true);
    expect(panel.querySelector<HTMLButtonElement>('[data-call-peer-mute=sam]')!.disabled).toBe(true);
    click('[data-call-volume-button]');
    expect(document.body.contains(panel)).toBe(false);
    click('[data-call-hangup]');
    expect(call.close).toHaveBeenCalledOnce();
  });

  it('renders local and peer media in the real participant list and changes focus as peers leave', async () => {
    const { call, show, host, button, click, update, profile } = setup(true);
    const remote = peer('sam', { imageUrl: '/sam.jpg', video: false, cameraOn: false });
    call.audioLevels.set({ self: [0.2, 0.6], sam: [0.9] });
    call.activeSpeakers.set(new Set(['self', 'sam']));
    call.canModerate.set(true);
    call.isSelfCoordinator.set(true);
    show([remote]);
    await vi.waitFor(() => {
      update();
      expect(host.querySelector('[data-call-peer=sam]')).not.toBeNull();
    });
    expect(host.querySelector('[data-call-peer=sam] img')?.getAttribute('src')).toBe('/sam.jpg');
    expect(host.querySelector('[data-call-wave=self] i')?.getAttribute('style')).toContain('20%');
    expect(button('[data-call-tile-mute=self]').disabled).toBe(true);
    expect(button('[data-call-tile-mute=sam]').getAttribute('data-call-mic-state')).toBe('speaking');
    click('[data-call-tile-mute=sam]');
    click('[data-call-tile-camera=sam]');
    click('[data-call-moderate=sam]');
    expect(call.togglePeerMute).toHaveBeenCalledWith('sam');
    expect(call.toggleReceivingVideo).toHaveBeenCalledWith('sam');
    expect(call.moderate).toHaveBeenCalledWith('sam', true);
    call.localStream.set(stream('active'));
    call.tiles.set([peer('sam', { mutedByAdmin: true })]);
    call.adminMuted.set(true);
    call.cameraOff.set(true);
    profile.update(user => ({ ...user, images: ['/local.jpg'] }));
    update();
    expect(button('[data-call-tile-mute=sam]').disabled).toBe(true);
    expect(host.querySelector('[data-call-peer=sam] video')?.getAttribute('hidden')).toBeNull();
    expect(host.querySelector('img.call-avatar')?.getAttribute('src')).toBe('/local.jpg');
    click('[data-call-moderate=sam]');
    expect(call.moderate).toHaveBeenLastCalledWith('sam', false);
    click('[data-call-zoom=sam]');
    expect(button('[data-call-zoom=sam]').getAttribute('aria-pressed')).toBe('true');
    expect(host.querySelector('[data-call-zoom=self]')).toBeNull();
    call.tiles.set([]);
    call.adminMuted.set(false);
    update();
    expect(host.querySelector('[data-call-zoom=sam]')).toBeNull();
    click('[data-call-zoom=self]');
    expect(button('[data-call-zoom=self]').getAttribute('aria-pressed')).toBe('true');
    click('[data-call-tile-mute=self]');
    click('[data-call-tile-camera=self]');
    expect(call.toggleMute).toHaveBeenCalledOnce();
    expect(call.toggleCamera).toHaveBeenCalledOnce();
  });

  it('accepts incoming audio only when available and keeps decline and header close independent', () => {
    const { call, show, host, button, click, popup, language, update } = setup();
    expect(host.querySelector('[data-chat-call]')).toBeNull();
    show([], 'incoming');
    expect(popup().model).toMatchObject({ title: 'en-chat.call.title', subtitle: 'Trail group',
      translateSubtitle: false, closeOnBackdrop: false });
    expect(host.querySelector('[data-call-hangup]')).toBeNull();
    expect(button('[data-call-accept]').disabled).toBe(true);
    click('[data-call-accept]');
    expect(call.join).not.toHaveBeenCalled();
    call.available.set(true);
    language.set('hu');
    update();
    expect(button('[data-call-accept]').textContent).toContain('hu-chat.call.accept.audio');
    click('[data-call-accept]');
    expect(call.join).toHaveBeenCalledExactlyOnceWith(false);
    click('[data-call-decline]');
    expect(call.decline).toHaveBeenCalledOnce();
    expect(call.close).not.toHaveBeenCalled();
    popup().model.onClose?.(new Event('click'));
    expect(call.close).toHaveBeenCalledOnce();
  });

  it('uses the current local stream, respects administrator and camera locks and routes hangup', () => {
    const { call, show, host, button, click, profile, update } = setup();
    show();
    expect(host.querySelector('[data-call-accept]')).toBeNull();
    expect(button('[data-call-mute]').disabled).toBe(true);
    expect(button('[data-call-camera]').disabled).toBe(true);
    expect(host.querySelector('.call-monogram--man')?.textContent).toBe('AM');
    call.localStream.set(stream('local'));
    call.activeSpeakers.set(new Set(['self']));
    update();
    const video = host.querySelector('video')!;
    expect(video.srcObject).toBe(call.localStream());
    expect(video.muted).toBe(true);
    expect(button('[data-call-tile-mute=self]').getAttribute('data-call-mic-state')).toBe('speaking');
    click('[data-call-mute]');
    click('[data-call-tile-camera=self]');
    call.adminMuted.set(true);
    call.muted.set(true);
    call.cameraPending.set(true);
    call.cameraOff.set(true);
    profile.update(user => ({ ...user, images: ['', '/self.jpg'] }));
    update();
    expect(video.hidden).toBe(true);
    expect(host.querySelector('img')?.getAttribute('src')).toBe('/self.jpg');
    expect(button('[data-call-mute]').getAttribute('aria-label')).toBe('en-chat.call.unmute');
    for (const selector of ['[data-call-mute]', '[data-call-tile-mute=self]', '[data-call-camera]', '[data-call-tile-camera=self]']) {
      expect(button(selector).disabled).toBe(true);
      click(selector);
    }
    expect(call.toggleMute).toHaveBeenCalledOnce();
    expect(call.toggleCamera).toHaveBeenCalledOnce();
    click('[data-call-hangup]');
    expect(call.close).toHaveBeenCalledOnce();
  });

  it('plays remote audio independently of video, updates streams in place and gates moderation', () => {
    const { call, show, host, click, button, update } = setup();
    const alex = peer('alex'), sam = peer('sam', { mutedByAdmin: true, video: false });
    show([alex, sam]);
    const [audio, muted] = Array.from(host.querySelectorAll('audio'));
    expect(audio.srcObject).toBe(alex.stream);
    expect(audio.volume).toBe(0.4);
    expect(audio.muted).toBe(false);
    expect(muted.muted).toBe(true);
    expect(host.querySelector<HTMLVideoElement>('[data-call-peer=sam] video')?.hidden).toBe(true);
    expect(host.querySelector('[data-call-peer=sam] .call-monogram')?.textContent).toBe('SAM');
    expect(host.querySelector('[data-call-moderate]')).toBeNull();
    expect(button('[data-call-tile-mute=sam]').disabled).toBe(true);
    click('[data-call-tile-mute=alex]');
    click('[data-call-tile-camera=alex]');
    expect(call.togglePeerMute).toHaveBeenCalledExactlyOnceWith('alex');
    expect(call.toggleReceivingVideo).toHaveBeenCalledExactlyOnceWith('alex');
    call.canModerate.set(true);
    call.coordinator.set('alex');
    call.peerMuted.set({ alex: true });
    const replaced = peer('alex');
    call.tiles.set([replaced, sam]);
    update();
    expect(host.querySelector('audio')).toBe(audio);
    expect(audio.srcObject).toBe(replaced.stream);
    expect(audio.muted).toBe(true);
    expect(host.querySelector('[data-call-peer=alex]')?.getAttribute('data-coordinator')).toBe('true');
    click('[data-call-moderate=alex]');
    click('[data-call-moderate=sam]');
    expect(call.moderate.mock.calls).toEqual([['alex', true], ['sam', false]]);
    call.tiles.set([sam]);
    update();
    expect(host.contains(audio)).toBe(false);
    expect(host.querySelector('audio')).toBe(muted);
  });

  it('keeps the audio unlock control until every current remote player succeeds', async () => {
    const { call, show, host, click, update } = setup();
    show([peer('alex'), peer('sam')]);
    const [alex, sam] = Array.from(host.querySelectorAll('audio'));
    const first = vi.fn<() => Promise<void>>().mockRejectedValueOnce(new Error('Autoplay blocked')).mockResolvedValue(undefined);
    const second = vi.fn<() => Promise<void>>().mockRejectedValueOnce(new Error('Still blocked')).mockResolvedValue(undefined);
    alex.play = first;
    sam.play = second;
    const retry = '[data-guide-field=call-play-audio]';
    alex.dispatchEvent(new Event('loadedmetadata'));
    await Promise.resolve();
    update();
    expect(host.querySelector(retry)).not.toBeNull();
    click(retry);
    await Promise.resolve(); await Promise.resolve();
    update();
    expect(host.querySelector(retry)).not.toBeNull();
    click(retry);
    await Promise.resolve(); await Promise.resolve();
    update();
    expect(first).toHaveBeenCalledTimes(3);
    expect(second).toHaveBeenCalledTimes(2);
    expect(call.resumeAudio).toHaveBeenCalledTimes(2);
    expect(host.querySelector(retry)).toBeNull();
  });

  it.each([false, true])('anchors the volume panel and separates master and participant changes, remote = %s', remote => {
    const { call, show, host, button, click, popup, update, releaseVolume } = setup();
    show(remote ? [peer('alex')] : []);
    const trigger = '[data-call-volume-button]';
    button(trigger).getBoundingClientRect = () => new DOMRect(300, 410, 40, 40);
    click(trigger);
    const volume = popup(1);
    const width = remote ? 560 : 320;
    expect(volume.zIndex).toBe(popup().zIndex + 100);
    expect(volume.model).toMatchObject({ backdrop: false, closeOnBackdrop: false,
      anchorRect: { top: 410, left: 320 - width / 2, width } });
    expect(button(trigger).getAttribute('aria-expanded')).toBe('true');
    const change = (selector: string, value: string) => {
      const field = host.querySelector<HTMLInputElement>(selector)!;
      field.value = value;
      field.dispatchEvent(new Event('input'));
    };
    change('[data-call-volume]', '65');
    expect(call.setVolume).toHaveBeenLastCalledWith(65, undefined);
    if (remote) {
      change('[data-call-peer-volume=alex]', '20');
      expect(call.setVolume).toHaveBeenLastCalledWith(20, 'alex');
      click('[data-call-peer-receive-video=alex]');
      expect(call.toggleReceivingVideo).toHaveBeenCalledExactlyOnceWith('alex');
      click('[data-call-speaker]');
      expect(call.speakerMuted()).toBe(true);
      expect(host.querySelector('audio')?.muted).toBe(true);
      expect(button('[data-call-peer-mute=alex]').disabled).toBe(true);
      click('[data-call-peer-mute=alex]');
      expect(call.togglePeerMute).not.toHaveBeenCalled();
      click('[data-call-speaker]');
      click('[data-call-peer-mute=alex]');
      expect(call.togglePeerMute).toHaveBeenCalledExactlyOnceWith('alex');
      volume.closeRequested.emit(new Event('click'));
      update();
    } else {
      click(trigger);
    }
    expect(releaseVolume).toHaveBeenCalledOnce();
    expect(host.querySelector('.call-volumes')).toBeNull();
    expect(button(trigger).getAttribute('aria-expanded')).toBe('false');
    expect(call.close).not.toHaveBeenCalled();
  });

  it('orders active speakers first, limits visible video to the reported page and restores the grid after zoom', async () => {
    const { call, show, list, host, click, popup, update } = setup();
    const participants = ['a', 'b', 'c', 'd', 'e'].map(id => peer(id));
    show(participants);
    const grid = list();
    const loaded = await firstValueFrom(grid.loadPage());
    expect(loaded.total).toBe(2);
    expect(loaded.items.map(page => page.ids)).toEqual([['self', 'a', 'b', 'c'], ['d', 'e']]);
    grid.viewportItemsChange.emit([loaded.items[1]]);
    expect(call.setVisibleVideoPeers).toHaveBeenCalledExactlyOnceWith(['d', 'e']);
    const model = popup().model, control = model.headerControls![0];
    if (!('kind' in control) || control.kind !== 'menu') throw Error('Expected the follow speakers menu');
    const item = control.items![0];
    expect(item.id).toBe('follow-speakers');
    model.onMenuSelect!({ control, itemSelect: { id: 'retired', item: { id: 'retired' }, sourceEvent: new Event('click') } });
    model.onMenuSelect!({ control, itemSelect: { id: item.id, item, sourceEvent: new Event('click') } });
    update();
    grid.setCursorIndex.mockClear();
    call.activeSpeakers.set(new Set(['e']));
    call.audioLevels.set({ e: [0.01, 0.6] });
    update();
    expect(grid.pages()[0].ids).toEqual(['e', 'self', 'a', 'b']);
    expect(grid.setCursorIndex).toHaveBeenCalledWith(0);
    expect(Array.from(host.querySelectorAll<HTMLElement>('[data-call-wave=e] i'), bar => bar.style.height)).toEqual(['8%', '60%']);
    click('[data-call-zoom=e]');
    expect(grid.pages().map(page => page.ids)).toEqual([['e']]);
    expect(host.querySelector('.call-grid-single')).not.toBeNull();
    call.activeSpeakers.set(new Set(['a']));
    update();
    expect(grid.pages()[0].ids).toEqual(['e']);
    click('[data-call-zoom=e]');
    expect(grid.pages()[0].ids).toEqual(['a', 'e', 'self', 'b']);
    click('[data-call-zoom=e]');
    call.tiles.set(participants.slice(0, 4));
    update();
    expect(grid.pages().flatMap(page => page.ids)).toEqual(['a', 'self', 'b', 'c', 'd']);
  });

  it('defaults to compact pages without group markers when media queries are unavailable', () => {
    const { show, list, resize } = setup(false, true, false);
    show(['a', 'b', 'c', 'd'].map(id => peer(id)));
    resize(960, 450);
    const pages = [...list().pages()];
    expect(pages.map(page => page.ids)).toEqual([['self', 'a', 'b', 'c'], ['d']]);
    expect(pages.map(page => page.columns)).toEqual([2, 1]);
    expect(list().config.showGroupMarker?.({
      group: { label: 'Participants', items: pages, startIndex: 0 },
      groupIndex: 0, query: { page: 1, pageSize: 16 }, scrollable: true, totalGroups: 1
    })).toBe(false);
  });

  it('recomputes participant capacity and releases the stage, guide contexts and viewport listener', () => {
    const { call, show, list, host, click, update, media, resize, observe, disconnect, registerContext,
      releaseCall, releaseVolume, fixture } = setup();
    show(['a', 'b', 'c', 'd', 'e'].map(id => peer(id)));
    expect(observe).toHaveBeenCalledWith(host.querySelector('.call-stage'));
    expect(list().pages()).toHaveLength(2);
    media.matches = false;
    const change = media.addEventListener.mock.calls.find(([type]) => type === 'change')![1];
    change();
    resize(920, 400);
    expect(list().pages()).toHaveLength(1);
    expect(list().pages()[0].columns).toBe(3);
    resize(300, 160);
    expect(list().pages()).toHaveLength(6);
    click('[data-call-zoom=self]');
    click('[data-call-volume-button]');
    expect(registerContext.mock.calls).toEqual([['chat.call'], ['chat.call.volume']]);
    call.open.set(false);
    update();
    expect(host.querySelector('[data-chat-call]')).toBeNull();
    expect(host.querySelector('audio')).toBeNull();
    expect(disconnect).toHaveBeenCalledOnce();
    expect(releaseCall).toHaveBeenCalledOnce();
    expect(releaseVolume).toHaveBeenCalledOnce();
    show([peer('alex')]);
    expect(host.querySelector('.call-volumes')).toBeNull();
    expect(list().pages().flatMap(page => page.ids)).toEqual(['self', 'alex']);
    fixture.destroy();
    expect(media.removeEventListener).toHaveBeenCalledWith('change', change);
    expect(disconnect).toHaveBeenCalledTimes(2);
    expect(releaseCall).toHaveBeenCalledTimes(2);
    expect(call.close).not.toHaveBeenCalled();
  });

  it('distinguishes local errors, notices and peer failure while an unnamed participant reconnects', async () => {
    const { call, show, host, update, click, button } = setup(true);
    call.coordinator.set('alex');
    call.error.set('chat.call.error.connection');
    call.notice.set('chat.call.notice.fallback');
    const remote = peer('alex', {
      state: 'failed', error: 'chat.call.error.peer', name: '', video: false, cameraOn: false, gender: 'man'
    });
    show([remote]);
    const local = () => host.querySelector<HTMLElement>('.call-tile:not([data-call-peer])')!;
    const participant = () => host.querySelector<HTMLElement>('[data-call-peer=alex]')!;
    await vi.waitFor(() => {
      update();
      expect(participant()).not.toBeNull();
    });
    expect(local().querySelector('.call-error')?.textContent).toContain('chat.call.error.connection');
    expect(local().textContent).not.toContain('chat.call.notice.fallback');
    expect(participant().querySelector('.call-monogram--man')?.textContent).toBe('ALEX');
    expect(participant().querySelector('.call-error')?.textContent).toContain('chat.call.error.peer');
    expect(participant().textContent).toContain('en-chat.call.participant');
    expect(participant().textContent).toContain('en-chat.call.coordinator');
    expect(participant().textContent).not.toContain('en-chat.call.peer.failed');
    call.error.set('chat.call.error.media');
    call.tiles.set([{ ...remote, state: 'connecting', error: undefined }]);
    update();
    expect(local().querySelector('.call-error')?.textContent).toContain('chat.call.notice.fallback');
    expect(participant().querySelector('.call-error')).toBeNull();
    expect(participant().textContent).toContain('en-chat.call.peer.connecting');
    call.error.set(null);
    call.notice.set(null);
    update();
    expect(local().querySelector('.call-error')).toBeNull();
    click('[data-call-volume-button]');
    const field = document.querySelector<HTMLInputElement>('[data-call-peer-volume=alex]')!;
    expect(field.value).toBe('100');
    expect(field.getAttribute('aria-label')).toBe('en-chat.call.volume: en-chat.call.participant');
    expect(field.closest('fieldset')?.querySelector('legend')?.textContent).toBe('en-chat.call.participant');
    expect(field.closest('fieldset')?.querySelector('output')?.textContent).toBe('100%');
    expect(document.querySelector('[data-call-volume-camera]')?.textContent).toContain('videocam');
    expect(button('[data-call-volume-button]').getAttribute('aria-expanded')).toBe('true');
    click('[data-call-volume-button]');
  });

  it('keeps call controls usable before the active profile has loaded', () => {
    const { call, show, host, button, click } = setup(false, false);
    show();
    expect(host.querySelector('.call-monogram')?.textContent).toBe('');
    expect(button('[data-call-tile-mute=self]').disabled).toBe(true);
    call.localStream.set(stream('local'));
    click('[data-call-volume-button]');
    expect(button('[data-call-volume-camera]').disabled).toBe(false);
    click('[data-call-volume-camera]');
    expect(call.toggleCamera).toHaveBeenCalledOnce();
  });

  it('allows remote audio playback to be unlocked in the live participant view', async () => {
    const { call, show, host, click, update } = setup(true);
    show([peer('alex')]);
    const audio = host.querySelector('audio')!;
    const play = vi.fn<() => Promise<void>>().mockRejectedValueOnce(new Error('Blocked')).mockResolvedValue(undefined);
    audio.play = play;
    audio.dispatchEvent(new Event('loadedmetadata'));
    const retry = '[data-guide-field=call-play-audio]';
    await vi.waitFor(() => {
      update();
      expect(host.querySelector(retry)).not.toBeNull();
    });
    click(retry);
    await vi.waitFor(() => {
      update();
      expect(host.querySelector(retry)).toBeNull();
    });
    expect(call.resumeAudio).toHaveBeenCalledOnce();
    expect(play).toHaveBeenCalledTimes(2);
  });
});
