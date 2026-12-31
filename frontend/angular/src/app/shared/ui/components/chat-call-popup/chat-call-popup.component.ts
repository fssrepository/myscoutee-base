import { MOBILE_VIEWPORT_QUERY } from '@fssrepository/myscoutee-components/foundation';
import { ExplanationGuideService } from '@common/app/shared/core/base/services/help/explanation-guide.service';
import { ChangeDetectionStrategy, Component, DestroyRef, ElementRef, Input, QueryList, ViewChildren, computed, effect, inject, signal, untracked, viewChild } from '@angular/core';
import { MatIconModule } from '@angular/material/icon';
import { of } from 'rxjs';
import { ChatCallService } from '@common/app/shared/core/base/services/chat/chat-call.service';
import { I18nService } from '@common/app/shared/core/base/services/localization/i18n.service';
import { AppUtils } from '@common/app/shared/core/base/app-utils';
import { ACTIVE_PROFILE } from '@common/app/shared/core/base/application-services';
import {
  PopupComponent,
  SmartListComponent,
  SmartListEmptyStateComponent,
  type PopupModel,
  type SmartListConfig,
  type SmartListLoadPage
} from '@fssrepository/myscoutee-components';

interface CallPage {
  id: string;
  ids: string[];
  self: boolean;
  peers: ReturnType<ChatCallService['tiles']>;
  columns: number;
}

@Component({
  selector: 'app-chat-call-popup', standalone: true,
  imports: [MatIconModule, PopupComponent, SmartListComponent, SmartListEmptyStateComponent],
  template: `
    @if (call.open()) {
      @let label = labels();
      <app-popup [model]="model()" [zIndex]="zIndex">
        <section class="call" data-chat-call [attr.data-call-state]="call.status()">
          @for (peer of call.tiles(); track peer.id) {
            <audio #remoteMedia [srcObject]="peer.stream" autoplay [muted]="call.speakerMuted() || !!call.peerMuted()[peer.id] || peer.mutedByAdmin"
              [volume]="call.playbackVolume(peer.id)" (loadedmetadata)="playMedia(remoteMedia)"></audio>
          }
          <div class="call-stage" data-guide-field="call-participants" #callStage>
            <app-smart-list #participantList class="call-participants" [config]="participantsConfig" [loadPage]="loadParticipants"
              [itemTemplate]="participantPage" (viewportItemsChange)="visiblePages($event)"></app-smart-list>
          </div>
          <ng-template #participantPage let-page>
            <div class="call-grid" [class.call-grid-single]="page.ids.length === 1" [style.--call-columns]="page.columns" [attr.data-call-page]="page.id">
              @if (page.self) {
              <article class="call-tile" [hidden]="focused() && focused() !== 'self'"
                [style.order]="page.ids.indexOf('self')"
                [class.call-failed]="!!call.error()"
                [class.call-muted]="call.muted() || call.adminMuted()"
                [class.call-speaking]="call.activeSpeakers().has('self')" [attr.data-coordinator]="call.isSelfCoordinator()">
                  <button type="button" class="call-mic-state" data-call-tile-mute="self" data-guide-field="call-self-mute" (click)="call.toggleMute()"
                    [attr.data-call-mic-state]="call.muted() || call.adminMuted() ? 'muted' : call.activeSpeakers().has('self') ? 'speaking' : 'idle'"
                    [disabled]="!call.localStream() || call.adminMuted()" [attr.aria-pressed]="call.muted() || call.adminMuted()"
                    [attr.aria-label]="(call.muted() ? label.unmute : label.mute)">
                    <mat-icon>{{ call.muted() || call.adminMuted() ? 'mic_off' : 'mic' }}</mat-icon>
                  </button>
                  <button type="button" class="call-camera-state" data-call-tile-camera="self" data-guide-field="call-self-camera" (click)="call.toggleCamera()"
                    [attr.data-call-camera-state]="call.cameraOff() ? 'off' : 'on'" [attr.aria-pressed]="call.cameraOff()"
                    [disabled]="!call.localStream() || call.cameraPending()" [attr.aria-label]="label.camera">
                    <mat-icon>{{ call.cameraOff() ? 'videocam_off' : 'videocam' }}</mat-icon>
                  </button>
                  <button type="button" class="tile-zoom" data-guide-field="call-zoom" data-call-zoom="self" (click)="zoom('self')"
                    [attr.aria-label]="(focused() === 'self' ? label.restoreGrid : label.enlarge)"
                    [attr.aria-pressed]="focused() === 'self'"><mat-icon>{{ focused() === 'self' ? 'fullscreen_exit' : 'fullscreen' }}</mat-icon></button>
                  @if (call.localStream(); as stream) {
                    <video [srcObject]="stream" autoplay playsinline [muted]="true" [hidden]="call.cameraOff()"></video>
                  }
                  @if (call.cameraOff() || !call.localStream()) {
                    @if (selfAvatar().imageUrl; as image) { <img class="call-avatar" [src]="image" [alt]="label.you" decoding="async" /> }
                    @else { <div class="call-avatar call-monogram" [class.call-monogram--man]="selfAvatar().gender === 'man'">{{ selfAvatar().initials }}</div> }
                  }
                  @if (call.error() && call.error() !== 'chat.call.error.media') {
                    <app-smart-list-empty-state class="call-error" tone="error" [label]="call.error()!"></app-smart-list-empty-state>
                  } @else if (call.notice(); as notice) {
                    <app-smart-list-empty-state class="call-error" [label]="notice"></app-smart-list-empty-state>
                  }
                  @if (call.audioLevels()['self']; as levels) {
                    <div class="call-wave" data-guide-field="call-spectrum" data-call-wave="self" role="img" [attr.aria-label]="label.speaking">
                      @for (level of levels; track $index) { <i [style.height.%]="Math.max(8, level * 100)"></i> }
                    </div>
                  }
                  <span>{{ label.you }}
                    @if (call.adminMuted()) { <small>{{ label.adminMuted }}</small> }
                    @if (call.isSelfCoordinator()) { <small>{{ label.coordinator }}</small> }
                  </span>
              </article>
              }
              @for (peer of page.peers; track peer.id) {
                <article class="call-tile" [attr.data-call-peer]="peer.id" [attr.data-peer-state]="peer.state"
                  [style.order]="page.ids.indexOf(peer.id)"
                  [attr.data-coordinator]="call.coordinator() === peer.id" [hidden]="focused() && focused() !== peer.id"
                  [class.call-speaking]="call.activeSpeakers().has(peer.id)"
                  [class.call-failed]="peer.state === 'failed'"
                  [class.call-muted]="call.speakerMuted() || !!call.peerMuted()[peer.id] || peer.mutedByAdmin">
                  <button type="button" class="call-mic-state" [attr.data-call-tile-mute]="peer.id" data-guide-field="call-peer-mute" (click)="call.togglePeerMute(peer.id)"
                    [attr.data-call-mic-state]="call.speakerMuted() || call.peerMuted()[peer.id] || peer.mutedByAdmin ? 'muted' : call.activeSpeakers().has(peer.id) ? 'speaking' : 'idle'"
                    [attr.aria-pressed]="call.speakerMuted() || !!call.peerMuted()[peer.id] || peer.mutedByAdmin"
                    [disabled]="call.speakerMuted() || peer.mutedByAdmin"
                    [attr.aria-label]="label.speaker + ': ' + (peer.name || label.participant)">
                    <mat-icon>{{ call.speakerMuted() || call.peerMuted()[peer.id] || peer.mutedByAdmin ? 'mic_off' : 'mic' }}</mat-icon>
                  </button>
                  <button type="button" class="call-camera-state" [attr.data-call-tile-camera]="peer.id" data-guide-field="call-peer-video" (click)="call.toggleReceivingVideo(peer.id)"
                    [attr.data-call-camera-state]="peer.cameraOn && peer.allowsVideo ? 'on' : 'off'" [attr.aria-pressed]="!peer.cameraOn || !peer.allowsVideo"
                    [attr.aria-label]="(peer.allowsVideo ? label.receiveVideoOff : label.receiveVideoOn) + ': ' + (peer.name || label.participant)">
                    <mat-icon>{{ peer.cameraOn && peer.allowsVideo ? 'videocam' : 'videocam_off' }}</mat-icon>
                  </button>
                  <button type="button" class="tile-zoom" data-guide-field="call-zoom" [attr.data-call-zoom]="peer.id" (click)="zoom(peer.id)"
                    [attr.aria-label]="(focused() === peer.id ? label.restoreGrid : label.enlarge)"
                    [attr.aria-pressed]="focused() === peer.id"><mat-icon>{{ focused() === peer.id ? 'fullscreen_exit' : 'fullscreen' }}</mat-icon></button>
                  @if (call.canModerate()) {
                    <button type="button" class="tile-mute" [attr.data-call-moderate]="peer.id" data-guide-field="call-admin-mute" (click)="call.moderate(peer.id, !peer.mutedByAdmin)"
                      [attr.aria-label]="(peer.mutedByAdmin ? label.adminRelease : label.adminMute)"
                      [attr.aria-pressed]="peer.mutedByAdmin"><mat-icon>{{ peer.mutedByAdmin ? 'mic_off' : 'mic' }}</mat-icon></button>
                  }
                  <video [srcObject]="peer.stream" autoplay playsinline [hidden]="!peer.video" [muted]="true"></video>
                  @if (!peer.video) {
                    @if (peer.imageUrl) { <img class="call-avatar" [src]="peer.imageUrl" [alt]="peer.name" decoding="async" /> }
                    @else { <div class="call-avatar call-monogram" [class.call-monogram--man]="peer.gender === 'man'">{{ peer.initials }}</div> }
                  }
                  @if (peer.error) {
                    <app-smart-list-empty-state class="call-error" tone="error" [label]="peer.error"></app-smart-list-empty-state>
                  }
                  @if (call.audioLevels()[peer.id]; as levels) {
                    <div class="call-wave" data-guide-field="call-spectrum" [attr.data-call-wave]="peer.id" role="img" [attr.aria-label]="label.speaking">
                      @for (level of levels; track $index) { <i [style.height.%]="Math.max(8, level * 100)"></i> }
                    </div>
                  }
                  <span>{{ peer.name || label.participant }}
                    @if (!peer.error) { <small>{{ label.peer[peer.state] }}</small> }
                    @if (peer.mutedByAdmin) { <small>{{ label.adminMuted }}</small> }
                    @if (call.coordinator() === peer.id) { <small>{{ label.coordinator }}</small> }
                  </span>
                </article>
              }
            </div>
          </ng-template>
          @if (call.status() === 'incoming') {
            <div class="call-actions">
              <button type="button" class="primary" data-call-accept data-guide-field="call-accept" (click)="call.join(false)" [disabled]="!call.available()">
                <mat-icon>call</mat-icon>{{ label.acceptAudio }}
              </button>
              <button type="button" class="danger" data-call-decline data-guide-field="call-decline" (click)="call.decline()">{{ label.decline }}</button>
            </div>
          } @else {
            @if (audioBlocked()) { <button type="button" data-guide-field="call-play-audio" (click)="enableAudio()">{{ label.playAudio }}</button> }
            <div class="call-actions">
              <button type="button" data-call-mute data-guide-field="call-microphone" [attr.aria-pressed]="call.muted()" (click)="call.toggleMute()"
                [disabled]="!call.localStream() || call.adminMuted()" [attr.aria-label]="(call.muted() ? label.unmute : label.mute)">
                <mat-icon>{{ call.muted() ? 'mic_off' : 'mic' }}</mat-icon>
              </button>
              <button type="button" data-call-camera data-guide-field="call-camera" [attr.aria-pressed]="call.cameraOff()" (click)="call.toggleCamera()"
                [disabled]="!call.localStream() || call.cameraPending()" [attr.aria-label]="label.camera">
                <mat-icon>{{ call.cameraOff() ? 'videocam_off' : 'videocam' }}</mat-icon>
              </button>
              <button type="button" data-call-volume-button data-guide-field="call-volume" [attr.aria-expanded]="!!volumePanel()" (click)="toggleVolume($event)"
                [class.call-control-muted]="call.speakerMuted()"
                [attr.aria-label]="label.volume"><mat-icon>{{ call.speakerMuted() ? 'volume_off' : 'volume_up' }}</mat-icon></button>
              <button type="button" class="danger" data-call-hangup data-guide-field="call-hangup" (click)="call.close()" [attr.aria-label]="label.hangup">
                <mat-icon>call_end</mat-icon>{{ label.hangup }}
              </button>
            </div>
            @if (volumePanel(); as volumeModel) {
              <app-popup [model]="volumeModel" [zIndex]="zIndex + 100" (closeRequested)="volumePanel.set(null)">
              <div class="call-volumes">
                <fieldset class="volume-channel"><legend>{{ label.me }}</legend>
                  <input type="range" data-call-volume data-guide-field="master-volume" min="0" max="100" step="5" [value]="call.volume()"
                    [attr.aria-label]="label.volume" (input)="setVolume($event)"><output>{{ call.volume() }}%</output>
                  <button type="button" data-call-speaker data-guide-field="master-mute" [attr.aria-pressed]="call.speakerMuted()"
                    (click)="call.speakerMuted.update(toggle)" [attr.aria-label]="label.speaker">
                    <mat-icon>{{ call.speakerMuted() ? 'volume_off' : 'volume_up' }}</mat-icon>
                  </button>
                  <button type="button" data-call-volume-camera data-guide-field="self-camera" [attr.aria-pressed]="call.cameraOff()"
                    [disabled]="!call.localStream() || call.cameraPending()" (click)="call.toggleCamera()" [attr.aria-label]="label.camera">
                    <mat-icon>{{ call.cameraOff() ? 'videocam_off' : 'videocam' }}</mat-icon>
                  </button>
                </fieldset>
                @for (peer of call.tiles(); track peer.id) {
                  <fieldset class="volume-channel"><legend>{{ peer.name || label.participant }}</legend>
                    <input type="range" [attr.data-call-peer-volume]="peer.id" data-guide-field="peer-volume" min="0" max="100" step="5" [value]="call.peerVolumes()[peer.id] ?? 100"
                      [attr.aria-label]="label.volume + ': ' + (peer.name || label.participant)" (input)="setVolume($event, peer.id)">
                    <output>{{ call.peerVolumes()[peer.id] ?? 100 }}%</output>
                    <button type="button" [attr.data-call-peer-mute]="peer.id" data-guide-field="peer-mute" [attr.aria-pressed]="call.speakerMuted() || !!call.peerMuted()[peer.id] || peer.mutedByAdmin"
                      [disabled]="call.speakerMuted() || peer.mutedByAdmin"
                      (click)="call.togglePeerMute(peer.id)" [attr.aria-label]="label.speaker + ': ' + (peer.name || label.participant)">
                      <mat-icon>{{ call.speakerMuted() || call.peerMuted()[peer.id] || peer.mutedByAdmin ? 'volume_off' : 'volume_up' }}</mat-icon>
                    </button>
                    <button type="button" [attr.data-call-peer-receive-video]="peer.id" data-guide-field="peer-video" [attr.aria-pressed]="!peer.cameraOn || !peer.allowsVideo"
                      (click)="call.toggleReceivingVideo(peer.id)"
                      [attr.aria-label]="(peer.allowsVideo ? label.receiveVideoOff : label.receiveVideoOn) + ': ' + (peer.name || label.participant)">
                      <mat-icon>{{ peer.cameraOn && peer.allowsVideo ? 'videocam' : 'videocam_off' }}</mat-icon>
                    </button>
                  </fieldset>
                }
              </div>
              </app-popup>
            }
          }
        </section>
      </app-popup>
    }
  `,
  styleUrl: './chat-call-popup.component.scss',
  changeDetection: ChangeDetectionStrategy.OnPush
})
export class ChatCallPopupComponent {
  private readonly profiles = inject(ACTIVE_PROFILE);
  protected readonly selfAvatar = computed(() => {
    const user = this.profiles.activeUserProfile();
    return { imageUrl: AppUtils.firstImageUrl(user?.images), initials: user?.initials ?? '', gender: user?.gender };
  });
  protected readonly call = inject(ChatCallService);
  protected readonly Math = Math;
  private readonly i18n = inject(I18nService);
  protected readonly audioBlocked = signal(false);
  protected readonly volumePanel = signal<PopupModel | null>(null);
  protected toggleVolume(event: Event): void {
    event.stopPropagation();
    if (this.volumePanel()) { this.volumePanel.set(null); return; }
    const rect = (event.currentTarget as HTMLElement).getBoundingClientRect(), width = this.call.tiles().length ? 560 : 320;
    this.volumePanel.set({ title: 'chat.call.volume', ariaLabel: 'chat.call.volume', size: 'default',
      backdrop: false, closeOnBackdrop: false, mobilePresentation: 'compact', bodyLayout: 'flush',
      anchorRect: { left: rect.left + rect.width / 2 - width / 2, top: rect.top, width } });
  }
  protected setVolume(event: Event, id?: string): void { this.call.setVolume(Number((event.target as HTMLInputElement).value), id); }
  private readonly selectedTile = signal<string | null>(null);
  protected readonly focused = computed(() => this.call.open() && (this.selectedTile() === 'self'
    || this.call.tiles().some(tile => tile.id === this.selectedTile())) ? this.selectedTile() : null);
  private readonly stage = viewChild<ElementRef<HTMLElement>>('callStage');
  private readonly participantList = viewChild<SmartListComponent<CallPage>>('participantList');
  private readonly stageSize = signal({ width: 320, height: 320 });
  private readonly compactMedia = globalThis.matchMedia?.(MOBILE_VIEWPORT_QUERY);
  private readonly compact = signal(this.compactMedia?.matches ?? true);
  protected readonly followSpeakers = signal(false);
  private readonly recentSpeakers = signal<readonly string[]>([]);
  private previousSpeakers: ReadonlySet<string> = new Set();
  private followedOrder = '';
  private readonly columns = computed(() => this.compact() ? 2
    : Math.max(1, Math.min(3, Math.floor((this.stageSize().width + 10) / 300))));
  private readonly capacity = computed(() => this.compact() ? 4 : this.columns() * Math.max(1,
    Math.min(2, Math.floor((this.stageSize().height + 10) / 170))));
  private readonly pages = computed<CallPage[]>(() => {
    const peers = this.call.tiles(), focus = this.focused();
    const ids = focus ? [focus] : ['self', ...peers.map(peer => peer.id)];
    if (!focus && this.followSpeakers()) {
      const active = this.call.activeSpeakers(), recent = this.recentSpeakers();
      const rank = (id: string) => { const index = recent.indexOf(id); return index < 0 ? recent.length : index; };
      ids.sort((a, b) => Number(active.has(b)) - Number(active.has(a)) || rank(a) - rank(b));
    }
    const pages: CallPage[] = [], capacity = focus ? 1 : this.capacity();
    for (let index = 0; index < ids.length; index += capacity) {
      const pageIds = ids.slice(index, index + capacity);
      pages.push({ id: String(index / capacity), ids: pageIds, self: pageIds.includes('self'),
        peers: pageIds.flatMap(id => peers.filter(peer => peer.id === id)), columns: Math.min(this.columns(), pageIds.length) });
    }
    return pages;
  });
  protected readonly participantsConfig: SmartListConfig<CallPage> = {
    pageSize: 16, initialPageSize: 16, mobilePageSizeCap: null, showStickyHeader: false, showGroupMarker: () => false,
    trackBy: (_index, page) => page.id, orientation: 'horizontal', compactHorizontal: true,
    desktopColumns: 1, snapMode: 'mandatory', mobileStepper: true,
    headerProgress: { enabled: false }, pagination: { mode: 'arrows', step: 'page' }
  };
  protected readonly loadParticipants: SmartListLoadPage<CallPage> = () => {
    const pages = untracked(this.pages); return of({ items: pages, total: pages.length });
  };
  protected visiblePages(pages: readonly CallPage[]): void {
    void this.call.setVisibleVideoPeers(pages.flatMap(page => page.peers.map(peer => peer.id)));
  }
  protected zoom(id: string): void { this.selectedTile.set(this.focused() === id ? null : id); }
  protected readonly toggle = (value: boolean) => !value;
  @Input() zIndex = 2400;
  @ViewChildren('remoteMedia') private media?: QueryList<ElementRef<HTMLAudioElement>>;
  private readonly guide = inject(ExplanationGuideService);
  constructor() {
    effect(onCleanup => {
      if (this.call.open()) onCleanup(untracked(() => this.guide.registerContext('chat.call')));
    });
    effect(onCleanup => {
      if (this.call.open() && this.volumePanel()) onCleanup(untracked(() => this.guide.registerContext('chat.call.volume')));
    });
    const mediaQuery = this.compactMedia;
    if (mediaQuery) {
      const updateCompact = () => this.compact.set(mediaQuery.matches);
      mediaQuery.addEventListener('change', updateCompact);
      inject(DestroyRef).onDestroy(() => mediaQuery.removeEventListener('change', updateCompact));
    }
    effect(onCleanup => {
      const stage = this.stage(); if (!stage) return;
      const observer = new ResizeObserver(([entry]) => this.stageSize.set({ width: entry.contentRect.width, height: entry.contentRect.height }));
      observer.observe(stage.nativeElement); onCleanup(() => observer.disconnect());
    });
    effect(() => {
      const pages = this.pages(), list = this.participantList(), follow = this.followSpeakers(), focus = this.focused();
      if (list) untracked(() => {
        list.syncVisibleItems(pages, { total: pages.length, hasMore: false });
        const order = pages.flatMap(page => page.ids).join('|');
        if (follow && !focus && order !== this.followedOrder) {
          this.followedOrder = order; void list.setCursorIndex(0);
        } else if (!follow) this.followedOrder = '';
      });
    });
    effect(() => {
      const active = this.call.activeSpeakers(), entered = [...active].filter(id => !this.previousSpeakers.has(id));
      this.previousSpeakers = active;
      if (entered.length) this.recentSpeakers.update(recent => [...entered.reverse(), ...recent.filter(id => !entered.includes(id))]);
    });
    effect(() => {
      if (!this.call.open()) {
        this.selectedTile.set(null); this.volumePanel.set(null); this.audioBlocked.set(false); this.recentSpeakers.set([]); this.previousSpeakers = new Set();
      }
    });
  }
  protected readonly labels = computed(() => {
    this.i18n.revision();
    const text = (key: string) => this.i18n.translate(key);
    return {
      acceptAudio: text('chat.call.accept.audio'),
      adminMute: text('chat.call.admin.mute'),
      adminMuted: text('chat.call.admin.muted'),
      adminRelease: text('chat.call.admin.release'),
      camera: text('chat.call.camera'),
      close: text('chat.call.close'),
      coordinator: text('chat.call.coordinator'),
      decline: text('chat.call.decline'),
      enlarge: text('chat.call.enlarge'),
      hangup: text('chat.call.hangup'),
      me: text('chat.call.me'),
      mute: text('chat.call.mute'),
      participant: text('chat.call.participant'),
      playAudio: text('chat.call.play.audio'),
      receiveVideoOff: text('chat.call.receive.video.off'),
      receiveVideoOn: text('chat.call.receive.video.on'),
      restoreGrid: text('chat.call.restore.grid'),
      speaker: text('chat.call.speaker'),
      speaking: text('chat.call.speaking'),
      title: text('chat.call.title'),
      unmute: text('chat.call.unmute'),
      volume: text('chat.call.volume'),
      you: text('chat.call.you'),
      peer: {
        connecting: text('chat.call.peer.connecting'),
        connected: text('chat.call.peer.connected'),
        failed: text('chat.call.peer.failed')
      } as Record<string, string>
    };
  });
  protected readonly model = computed<PopupModel>(() => ({ title: this.labels().title, subtitle: this.call.title(), translateSubtitle: false,
      ariaLabel: this.labels().title, closeAriaLabel: this.labels().close,
      size: 'wide', height: 'full', bodyLayout: 'fill', headerTone: 'accent', backdropTone: 'dim', closeOnBackdrop: false,
      headerControls: [{ id: 'call-follow-speakers', kind: 'menu', menuKind: 'inline', items: [{
        id: 'follow-speakers', kind: 'toggle', layout: 'pill', icon: 'record_voice_over', label: 'chat.call.follow.speakers',
        palette: 'blue', showToggleIndicator: true, checked: () => this.followSpeakers(), closeOnSelect: false
      }] }], onMenuSelect: event => { if (event.itemSelect.item.id === 'follow-speakers') this.followSpeakers.update(this.toggle); },
      onClose: () => { void this.call.close(); } }));
  protected playMedia(element: HTMLMediaElement): void {
    void element.play().catch(() => this.audioBlocked.set(true));
  }
  protected async enableAudio(): Promise<void> {
    this.call.resumeAudio();
    const results = await Promise.allSettled(this.media?.map(media => media.nativeElement.play()) ?? []);
    this.audioBlocked.set(results.some(result => result.status === 'rejected'));
  }
}
