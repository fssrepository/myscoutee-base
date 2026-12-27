// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CALL_TRANSPORT } from '@shared/core/base/application-services';
import { ChatCallService } from '@shared/core/base/services/chat/chat-call.service';
import { Injector } from '../runtime/services';
import { Calls } from './Calls';

describe('Call media and participant controls', () => {
  let scope, root, host, calls, services;
  const local = { id: 'alice', images: [], initials: 'A' };
  const peer = id => ({ sessionId: id, userId: id, mutedByAdmin: false });
  const button = selector => host.querySelector(selector);
  const click = selector => act(async () => button(selector).click());
  const render = () => act(async () => root.render(<Calls services={services} user={local} t={key => key}/>));

  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    scope = new Injector();
    scope.values.set(CALL_TRANSPORT, {});
    calls = scope.get(ChatCallService);
    services = { calls, guide: { registerContext: vi.fn(() => vi.fn()) } };
    host = document.body.appendChild(document.createElement('div'));
    root = createRoot(host);
    calls.open.set(true);
    calls.status.set('active');
  });
  afterEach(() => {
    act(() => root.unmount());
    calls.localStream.set(null);
    scope.destroy();
    host.remove();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('only accepts an available invitation and lets the user decline independently', async () => {
    const join = vi.spyOn(calls, 'join').mockResolvedValue();
    calls.status.set('incoming');
    await render();
    expect(button('[data-call-accept]').disabled).toBe(true);
    await click('[data-call-accept]');
    expect(join).not.toHaveBeenCalled();
    await act(async () => calls.available.set(true));
    await click('[data-call-accept]');
    expect(join).toHaveBeenCalledExactlyOnceWith(false);
    await click('[data-call-decline]');
    expect(calls.open()).toBe(false);
    expect(button('[data-chat-call]')).toBeNull();
  });

  it('retries blocked playback and detaches the remote audio and video when the room closes', async () => {
    const stream = { id: 'remote-stream' };
    const play = vi.spyOn(HTMLMediaElement.prototype, 'play').mockRejectedValueOnce(new Error('Autoplay blocked'))
      .mockResolvedValue(undefined);
    const resume = vi.spyOn(calls, 'resumeAudio').mockImplementation(() => {});
    calls.participants.set([peer('bob')]);
    calls.remotes.set([{ id: 'bob', video: true, stream, state: 'connected' }]);
    await render();
    const audio = button('audio'), video = button('video');
    expect(audio.srcObject).toBe(stream);
    expect(video.srcObject).toBe(stream);
    await act(async () => audio.dispatchEvent(new Event('loadedmetadata')));
    await click('[data-guide-field="call-play-audio"]');
    expect(resume).toHaveBeenCalledOnce();
    expect(play).toHaveBeenCalledTimes(2);
    expect(button('[data-guide-field="call-play-audio"]')).toBeNull();
    await click('[data-call-hangup]');
    expect(calls.open()).toBe(false);
    expect(audio.srcObject).toBeNull();
    expect(video.srcObject).toBeNull();
  });

  it('keeps global volume, peer volume and mute independent when the panel reopens', async () => {
    const adjust = (selector, value) => act(async () => {
      const field = document.querySelector(selector);
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(field, String(value));
      field.dispatchEvent(new Event('input', { bubbles: true }));
    });
    calls.participants.set([peer('bob')]);
    await render();
    await click('[data-call-volume-button]');
    await adjust('[data-call-volume]', 50);
    await adjust('[data-call-peer-volume="bob"]', 40);
    expect(button('audio').volume).toBeCloseTo(.2);
    await act(async () => document.querySelector('[data-call-speaker]').click());
    expect(button('audio').muted).toBe(true);
    expect(button('[data-call-tile-mute="bob"]').disabled).toBe(true);
    await click('[data-call-volume-button]');
    await click('[data-call-volume-button]');
    expect(document.querySelector('[data-call-peer-volume="bob"]').value).toBe('40');
    expect(document.querySelector('[data-call-volume]').value).toBe('50');
  });

  it('keeps tile and toolbar controls in sync and respects forced mute and camera requests', async () => {
    const track = { enabled: false };
    const stream = { getAudioTracks: () => [track] };
    const camera = vi.spyOn(calls, 'toggleCamera').mockResolvedValue();
    calls.localStream.set(stream);
    await render();
    expect(button('video').srcObject).toBe(stream);
    await click('[data-call-tile-mute="self"]');
    expect(track.enabled).toBe(true);
    expect(button('[data-call-mute]').getAttribute('aria-pressed')).toBe('false');
    await click('[data-call-mute]');
    expect(track.enabled).toBe(false);
    await click('[data-call-camera]');
    await click('[data-call-tile-camera="self"]');
    await click('[data-call-volume-button]');
    await act(async () => document.querySelector('[data-call-volume-camera]').click());
    expect(camera).toHaveBeenCalledTimes(3);
    await act(async () => { calls.adminMuted.set(true); calls.cameraPending.set(true); });
    expect(button('[data-call-mute]').disabled).toBe(true);
    expect(button('[data-call-tile-mute="self"]').disabled).toBe(true);
    expect(button('[data-call-camera]').disabled).toBe(true);
    expect(document.querySelector('[data-call-volume-camera]').disabled).toBe(true);
  });

  it('follows speakers, limits video to the focused tile and restores the group', async () => {
    calls.participants.set([peer('bob'), peer('carol')]);
    calls.coordinator.set('carol');
    calls.audioLevels.set({ carol: [0, .74] });
    calls.error.set('connection.error');
    calls.notice.set('room.notice');
    calls.verificationCode.set('1234');
    await render();
    expect(button('code').textContent).toBe('1234');
    expect(host.textContent).toContain('chat.call.coordinator');
    expect(host.textContent).toContain('room.notice');
    expect(host.textContent).toContain('connection.error');
    expect([...host.querySelectorAll('[data-call-wave="carol"] i')].map(mark => mark.style.height)).toEqual(['8%', '74%']);
    await click('[data-guide-field="call-follow-speakers"]');
    await act(async () => calls.activeSpeakers.set(new Set(['carol'])));
    expect(button('[data-call-zoom]').dataset.callZoom).toBe('carol');
    await click('[data-call-zoom="bob"]');
    expect(host.querySelectorAll('.call-tile')).toHaveLength(1);
    expect(calls.receivesVideo('bob')).toBe(true);
    expect(calls.receivesVideo('carol')).toBe(false);
    await click('[data-call-zoom="bob"]');
    expect(host.querySelectorAll('.call-tile')).toHaveLength(3);
    expect(calls.receivesVideo('carol')).toBe(true);
    await act(async () => calls.open.set(false));
    expect(calls.receivesVideo('carol')).toBe(false);
  });

  it('only offers moderation to local moderators and reflects mute decisions from the room', async () => {
    vi.spyOn(calls, 'isSelf').mockImplementation(id => id === 'alice');
    const moderate = vi.spyOn(calls, 'moderate').mockResolvedValue();
    const admin = { ...peer('alice'), moderator: true };
    const bob = peer('bob');
    calls.participants.set([peer('alice'), bob]);
    calls.remotes.set([{ id: 'bob', state: 'failed', error: 'chat.call.error.direct' }]);
    await render();
    expect(button('.call-tile [role=alert]').textContent).toBe('chat.call.error.direct');
    expect(button('[data-call-moderate]')).toBeNull();
    act(() => calls.participants.set([admin, bob]));
    expect(button('[data-call-moderate="alice"]')).toBeNull();
    await click('[data-call-moderate="bob"]');
    expect(moderate).toHaveBeenLastCalledWith('bob', true);
    expect(button('[data-call-tile-mute="bob"]').disabled).toBe(false);
    act(() => calls.participants.set([admin, { ...bob, mutedByAdmin: true }]));
    expect(button('[data-call-tile-mute="bob"]').disabled).toBe(true);
    expect(button('[data-call-moderate="bob"]').textContent).toBe('chat.call.admin.release');
    await click('[data-call-moderate="bob"]');
    expect(moderate).toHaveBeenLastCalledWith('bob', false);
  });

  it('pages visible video subscriptions after a resize and releases the observer when closed', async () => {
    let observer;
    let viewport;
    vi.stubGlobal('IntersectionObserver', class {
      constructor(notify) { this.notify = notify; }
      observe(target) { if (target.hasAttribute('data-smart-list-index')) viewport = this; }
      unobserve() {}
      disconnect() {}
    });
    vi.stubGlobal('ResizeObserver', class {
      constructor(notify) { this.notify = notify; }
      observe(target) { if (target.classList?.contains('call-stage')) observer = this; }
      unobserve() {}
      disconnect = vi.fn();
    });
    calls.participants.set([peer('bob'), peer('carol'), peer('dan')]);
    await render();
    const resize = (width, height) => act(async () => observer.notify([{ contentRect: { width, height } }]));
    const actions = '[data-guide-field="call-follow-speakers"]';
    const controls = () => button(actions).parentElement;
    expect(controls().querySelectorAll('button')).toHaveLength(1);
    await resize(600, 170);
    expect(controls().textContent).toContain('1 / 2');
    expect(calls.receivesVideo('bob')).toBe(true);
    expect(calls.receivesVideo('dan')).toBe(false);
    const [first, second] = host.querySelectorAll('.call-stage [data-smart-list-index]');
    await act(async () => viewport.notify([{ target: first, isIntersecting: true }, { target: second, isIntersecting: true }]));
    expect(controls().textContent).toContain('1 / 2');
    await act(async () => viewport.notify([{ target: first, isIntersecting: false }]));
    expect(controls().textContent).toContain('2 / 2');
    expect(calls.receivesVideo('dan')).toBe(true);
    await act(async () => viewport.notify([{ target: second, isIntersecting: false }, { target: first, isIntersecting: true }]));
    await resize(0, 0);
    expect(controls().textContent).toContain('1 / 2');
    await click(actions + ' ~ button:last-child');
    expect(controls().textContent).toContain('2 / 2');
    expect(calls.receivesVideo('bob')).toBe(false);
    expect(calls.receivesVideo('dan')).toBe(true);
    await click(actions + ' + button');
    expect(controls().textContent).toContain('1 / 2');
    await resize(900, 340);
    expect(calls.receivesVideo('dan')).toBe(true);
    await click('[aria-label="chat.call.close"]');
    expect(calls.open()).toBe(false);
    expect(observer.disconnect).toHaveBeenCalledOnce();
  });

  it('closes the volume panel independently of the call and retains local peer preferences', async () => {
    calls.participants.set([peer('bob')]);
    await render();
    await click('[data-call-volume-button]');
    await act(async () => document.querySelector('[data-call-peer-mute="bob"]').click());
    await act(async () => document.querySelector('[data-call-peer-receive-video="bob"]').click());
    expect(calls.receivesVideo('bob')).toBe(false);
    await act(async () => document.querySelector('[role=dialog][aria-label="chat.call.volume"] .ui-popup__close').click());
    expect(button('[data-call-volume-button]').getAttribute('aria-expanded')).toBe('false');
    expect(button('audio').muted).toBe(true);
    expect(calls.open()).toBe(true);
    await click('[data-call-tile-mute="bob"]');
    await click('[data-call-tile-camera="bob"]');
    expect(button('audio').muted).toBe(false);
    expect(calls.receivesVideo('bob')).toBe(true);
  });
});
