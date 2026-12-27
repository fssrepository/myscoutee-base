import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Popup, SmartList, useMobileViewport } from '@fssrepository/myscoutee-components';
import { Avatar } from '../Avatar.jsx';
import { AppUtils } from '@shared/core/base/app-utils';
import { useSignal } from '../runtime/reactive.js';

function Media({ stream, video = false, muted = false, volume = 1, onBlocked }) {
  const ref = useRef(null);
  useEffect(() => {
    const element = ref.current;
    element.srcObject = stream;
    return () => { element.srcObject = null; };
  }, [stream]);
  useEffect(() => { ref.current.volume = volume; }, [volume]);
  return video
    ? <video muted autoPlay playsInline ref={ref} />
    : <audio autoPlay muted={muted} ref={ref} onLoadedMetadata={() => {
        ref.current.play().catch(() => onBlocked(true));
      }} />;
}

export function Calls({ services, t, user }) {
  const call = services.calls;
  const open = useSignal(call.open);
  return open && user ? <Room call={call} t={t} user={user} guide={services.guide} /> : null;
}

function Spectrum({ call, id, label }) {
  const marks = useSignal(call.audioLevels)[id];
  return marks && <div className="call-spectrum" data-call-wave={id} data-guide-field="call-spectrum" role="img" aria-label={label}>
    {marks.map((mark, index) => <i key={index} style={{ height: Math.max(8, mark * 100) + '%' }} />)}
  </div>;
}

function PeerControls({ call, tile, t, inPanel = false }) {
  const { id, name, mutedByAdmin, cameraOn, allowsVideo } = tile;
  const muted = useSignal(call.peerMuted);
  const speakerMuted = useSignal(call.speakerMuted);
  const label = name || t('chat.call.participant');
  const videoAction = t(allowsVideo ? 'chat.call.receive.video.off' : 'chat.call.receive.video.on');
  return <>
    <button data-guide-field={inPanel ? 'peer-mute' : 'call-peer-mute'}
      data-call-tile-mute={inPanel ? undefined : id} data-call-peer-mute={inPanel ? id : undefined}
      aria-label={t('chat.call.speaker') + ' · ' + label} disabled={speakerMuted || mutedByAdmin}
      aria-pressed={speakerMuted || !!muted[id] || mutedByAdmin} onClick={() => call.togglePeerMute(id)}>
      {t('chat.call.speaker')}</button>
    <button data-guide-field={inPanel ? 'peer-video' : 'call-peer-video'}
      data-call-tile-camera={inPanel ? undefined : id} data-call-peer-receive-video={inPanel ? id : undefined}
      aria-label={videoAction + ' · ' + label} aria-pressed={!cameraOn || !allowsVideo}
      onClick={() => call.toggleReceivingVideo(id)}>{videoAction}</button>
  </>;
}

const participantList = {
  trackBy: (_index, page) => page.id, orientation: 'horizontal', desktopColumns: 1,
  showStickyHeader: false, snapMode: 'mandatory', mobilePageSizeCap: null,
  containerClass: ['smart-list--compact-horizontal'], headerProgress: { enabled: false }
};

export function participantPages(tiles, compact, width, height) {
  const columns = compact ? 2 : Math.max(1, Math.min(3, Math.floor((width + 10) / 300)));
  const rows = compact ? 2 : Math.max(1, Math.min(2, Math.floor((height + 10) / 170)));
  const capacity = columns * rows;
  const result = [];
  for (let start = 0; start < tiles.length; start += capacity) {
    const items = tiles.slice(start, start + capacity);
    result.push({ id: String(result.length), items, columns: Math.min(columns, items.length) });
  }
  return result;
}

function Participants({ call, user, t, tiles, cameraOff, stream, adminMuted, muted, cameraPending }) {
  const speakers = useSignal(call.activeSpeakers);
  const coordinator = useSignal(call.coordinator);
  const canModerate = useSignal(call.canModerate);
  const compact = useMobileViewport();
  const [following, setFollowing] = useState(false);
  const [focus, setFocus] = useState(null);
  const [recent, setRecent] = useState([]);
  const [page, setPage] = useState(0);
  const [size, setSize] = useState({ width: 900, height: 340 });
  const stage = useRef(null);
  useEffect(() => {
    if (!globalThis.ResizeObserver) return;
    const observer = new ResizeObserver(([entry]) => {
      const { width, height } = entry.contentRect;
      if (width && height) setSize({ width, height });
    });
    observer.observe(stage.current);
    return () => observer.disconnect();
  }, []);
  const previous = useRef(new Set());
  useEffect(() => {
    const entered = [...speakers].filter(id => !previous.current.has(id));
    previous.current = speakers;
    if (entered.length) {
      setRecent(last => [...entered.reverse(), ...last.filter(id => !entered.includes(id))]);
    }
  }, [speakers]);

  const self = useMemo(() => ({
    id: 'self', name: t('chat.call.you'), video: !cameraOff && !!stream, stream,
    imageUrl: AppUtils.firstImageUrl(user.images), initials: user.initials, mutedByAdmin: adminMuted
  }), [user, t, cameraOff, stream, adminMuted]);
  const all = [self, ...tiles];
  const focused = all.find(tile => tile.id === focus);
  if (following) {
    const rank = new Map(recent.map((id, index) => [id, index]));
    all.sort((a, b) => Number(speakers.has(b.id)) - Number(speakers.has(a.id))
      || (rank.get(a.id) ?? recent.length) - (rank.get(b.id) ?? recent.length));
  }
  const pages = participantPages(focused ? [focused] : all, compact, size.width, size.height);
  const current = Math.min(page, pages.length - 1);
  function navigate(index) {
    setPage(index);
    stage.current?.querySelector('[data-smart-list-index="' + index + '"]')
      ?.scrollIntoView?.({ block: 'nearest', inline: 'start' });
  }
  const order = following && !focused ? JSON.stringify(all.map(tile => tile.id)) : '';
  useEffect(() => { if (order) navigate(0); }, [order]);
  const visibleIds = JSON.stringify(pages[current].items.filter(tile => tile.id !== 'self').map(tile => tile.id));
  useEffect(() => { void call.setVisibleVideoPeers(JSON.parse(visibleIds)); }, [call, visibleIds]);
  useEffect(() => () => { void call.setVisibleVideoPeers([]); }, [call]);

  const grid = ({ id: pageId, items, columns }) =>
    <div className="call-grid" style={{ gridTemplateColumns: 'repeat(' + columns + ', minmax(0, 1fr))' }}>
      {items.map(tile => {
        const { id, name, mutedByAdmin } = tile;
        const isLocal = tile.id === 'self';
        return <article className="call-tile" key={id} data-speaking={speakers.has(id)}>
          {tile.video && pageId === pages[current].id ? <Media video stream={tile.stream} /> : <Avatar avatar={tile} className="call-initials"/>}
          <div className="call-caption">
            <span>{name || t('chat.call.participant')}</span>
            {tile.state && <small>{t('chat.call.peer.' + tile.state)}</small>}
            {(isLocal ? call.isSelfCoordinator() : coordinator === id) && <small>{t('chat.call.coordinator')}</small>}
            {mutedByAdmin && <small>{t('chat.call.admin.muted')}</small>}
            {tile.error && <p role="alert">{t(tile.error)}</p>}
            <Spectrum id={id} call={call} label={t('chat.call.speaking')} />
          </div>
          <div className="actions">
            <button data-call-zoom={id} data-guide-field="call-zoom" aria-pressed={!!focused}
              onClick={() => { setFocus(focused ? null : id); setPage(0); }}>
              {t(focused ? 'chat.call.restore.grid' : 'chat.call.enlarge')}</button>
            {isLocal ? <>
              <button data-guide-field="call-self-mute" data-call-tile-mute="self" aria-pressed={muted || adminMuted}
                disabled={!stream || adminMuted} onClick={() => call.toggleMute()}>{t(muted ? 'chat.call.unmute' : 'chat.call.mute')}</button>
              <button data-guide-field="call-self-camera" data-call-tile-camera="self" aria-pressed={cameraOff}
                disabled={!stream || cameraPending} onClick={() => call.toggleCamera()}>{t('chat.call.camera')}</button>
            </> : <>
              <PeerControls {...{ call, tile, t }} />
              {canModerate && <button data-call-moderate={id} data-guide-field="call-admin-mute" aria-pressed={mutedByAdmin}
                onClick={() => call.moderate(id, !mutedByAdmin)}>
                {t(mutedByAdmin ? 'chat.call.admin.release' : 'chat.call.admin.mute')}</button>}
            </>}
          </div>
        </article>;
      })}
    </div>;
  return <>
    <div className="actions">
      <button aria-pressed={following} data-guide-field="call-follow-speakers"
        onClick={() => { setFollowing(!following); navigate(0); }}>{t('chat.call.follow.speakers')}</button>
      {pages.length > 1 && <>
        <button disabled={!current} onClick={() => navigate(current - 1)}>{t('back')}</button>
        <span>{current + 1} / {pages.length}</span>
        <button disabled={current === pages.length - 1} onClick={() => navigate(current + 1)}>{t('next')}</button>
      </>}
    </div>
    <div ref={stage} className="call-stage" data-guide-field="call-participants">
      {pages.length === 1 ? grid(pages[0]) : <SmartList config={participantList} items={pages} renderItem={grid}
        onViewportItemsChange={visible => { if (visible.length === 1) setPage(Number(visible[0].id)); }}/>}
    </div>
  </>;
}

function Room({ call, t, user, guide }) {
  const [anchor, setAnchor] = useState(null);
  useEffect(() => guide.registerContext('chat.call'), [guide]);
  useEffect(() => {
    if (anchor) return guide.registerContext('chat.call.volume');
  }, [anchor, guide]);
  const title = useSignal(call.title);
  const available = useSignal(call.available);
  const status = useSignal(call.status);
  const error = useSignal(call.error);
  const notice = useSignal(call.notice);
  const verificationCode = useSignal(call.verificationCode);
  const tiles = useSignal(call.tiles);
  const stream = useSignal(call.localStream);
  const muted = useSignal(call.muted);
  const adminMuted = useSignal(call.adminMuted);
  const cameraOff = useSignal(call.cameraOff);
  const cameraPending = useSignal(call.cameraPending);
  const speakerMuted = useSignal(call.speakerMuted);
  const volume = useSignal(call.volume);
  const peerMuted = useSignal(call.peerMuted);
  const peerVolumes = useSignal(call.peerVolumes);
  const [blocked, setBlocked] = useState(false);
  const room = useRef(null);
  const model = useMemo(() => ({
    title: 'chat.call.title', subtitle: title, translateSubtitle: false, closeAriaLabel: 'chat.call.close',
    size: 'wide', height: 'full', closeOnBackdrop: false, onClose: () => call.close()
  }), [call, title]);
  async function enableAudio() {
    call.resumeAudio();
    const results = await Promise.allSettled([...room.current.querySelectorAll('audio')].map(media => media.play()));
    setBlocked(results.some(result => result.status === 'rejected'));
  }
  function toggleVolume(event) {
    const rect = event.currentTarget.getBoundingClientRect();
    const width = tiles.length ? 560 : 320;
    setAnchor(anchor ? null : { left: rect.left + (rect.width - width) / 2, top: rect.top, width });
  }
  return <Popup guideContext="chat.call" model={model} zIndex={2700}>
    <section className="stack call-room" data-chat-call="" data-call-state={status} ref={room}>
      {tiles.map(peer => <Media key={peer.id} stream={peer.stream} onBlocked={setBlocked}
        muted={speakerMuted || !!peerMuted[peer.id] || peer.mutedByAdmin} volume={call.playbackVolume(peer.id)} />)}
      <p role="status">{t('chat.call.status.' + status)}</p>
      {error && <p className="error" role="alert">{t(error)}</p>}
      {notice && <p role="status">{t(notice)}</p>}
      {verificationCode && <details>
        <summary>{t('chat.call.verify')}</summary>
        <code>{verificationCode}</code><p>{t('chat.call.verify.help')}</p>
      </details>}
      <Participants {...{ call, user, t, tiles, cameraOff, stream, adminMuted, muted, cameraPending }} />
      {status === 'incoming'
        ? <div className="actions">
            <button className="primary" data-call-accept="" data-guide-field="call-accept" disabled={!available}
              onClick={() => call.join(false)}>{t('chat.call.accept.audio')}</button>
            <button data-call-decline="" data-guide-field="call-decline" onClick={() => call.decline()}>{t('chat.call.decline')}</button>
          </div>
        : <>
            {blocked && <button data-guide-field="call-play-audio" onClick={enableAudio}>{t('chat.call.play.audio')}</button>}
            <div className="actions">
              <button data-call-mute="" data-guide-field="call-microphone" aria-pressed={muted} disabled={!stream || adminMuted}
                onClick={() => call.toggleMute()}>{t(muted ? 'chat.call.unmute' : 'chat.call.mute')}</button>
              <button data-call-camera="" data-guide-field="call-camera" aria-pressed={cameraOff} disabled={!stream || cameraPending}
                onClick={() => call.toggleCamera()}>{t('chat.call.camera')}</button>
              <button data-call-volume-button="" data-guide-field="call-volume" aria-expanded={!!anchor}
                onClick={toggleVolume}>{t('chat.call.volume')}</button>
              <button data-call-hangup="" data-guide-field="call-hangup" onClick={() => call.close()}>{t('chat.call.hangup')}</button>
            </div>
            {anchor && <Popup guideContext="chat.call.volume" onClose={() => setAnchor(null)} model={{
              title: 'chat.call.volume', backdrop: false, closeOnBackdrop: false, mobilePresentation: 'compact', anchorRect: anchor
            }}>
              <fieldset className="stack">
                <legend>{t('chat.call.me')}</legend>
                <label>{t('chat.call.volume')} · {volume}%
                  <input type="range" min="0" max="100" step="5" value={volume} data-call-volume="" data-guide-field="master-volume"
                    onChange={event => call.setVolume(Number(event.target.value))} /></label>
                <div className="actions">
                  <button data-call-speaker="" data-guide-field="master-mute" aria-pressed={speakerMuted}
                    onClick={() => call.speakerMuted.set(!speakerMuted)}>{t('chat.call.speaker')}</button>
                  <button data-call-volume-camera="" data-guide-field="self-camera" aria-pressed={cameraOff}
                    disabled={!stream || cameraPending} onClick={() => call.toggleCamera()}>{t('chat.call.camera')}</button>
                </div>
              </fieldset>
              {tiles.map(tile => <fieldset key={tile.id} className="stack">
                <legend>{tile.name || t('chat.call.participant')}</legend>
                <label>{t('chat.call.volume')} · {peerVolumes[tile.id] ?? 100}%
                  <input type="range" min="0" max="100" step="5" data-call-peer-volume={tile.id} data-guide-field="peer-volume"
                    value={peerVolumes[tile.id] ?? 100} onChange={event => call.setVolume(Number(event.target.value), tile.id)} />
                </label>
                <div className="actions"><PeerControls {...{ call, tile, t }} inPanel /></div>
              </fieldset>)}
            </Popup>}
          </>}
    </section>
  </Popup>;
}
