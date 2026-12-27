import { TestBed } from '@platform/testing';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CALL_TRANSPORT } from '../../application-services';
import type { ChatDTO, ChatLiveEvent } from '../../../contracts/chat/chat.interface';
import type { ChatCallEvent, ChatCallParticipant } from '../../../contracts/chat/chat-call.interface';
import { ChatCallService } from './chat-call.service';
import { ChatCallMls, type CallMlsCommit } from './chat-call-mls';

const chat: ChatDTO = {
  id: 'group', title: 'Group', memberIds: ['me', 'sam'], avatar: '', lastMessage: '', lastSenderId: '', unread: 0,
  members: [{ id: 'sam', name: 'Sam', gender: 'woman', initials: 'S', imageUrl: '/sam.jpg' }]
};
const configuration: ChatCallEvent = { kind: 'configuration', available: true, nodes: [
  { id: 'direct', label: 'Direct', urls: [] },
  { id: 'unsupported', label: 'Other', urls: ['https://example.invalid'] },
  { id: 'office', label: 'Office', urls: ['stun:example.invalid'] }
] };
const invite: ChatCallEvent = { kind: 'invite', callId: 'room', nodeId: 'office', video: false };
const self: ChatCallParticipant = {
  userId: 'me', sessionId: 'self', clientId: 'client', bundle: 'local', moderator: true, mutedByAdmin: false, video: false
};
const remote: ChatCallParticipant = { ...self, userId: 'sam', sessionId: 'peer', clientId: 'other', moderator: false, video: true };
const roster = (...participants: ChatCallParticipant[]): ChatCallEvent => ({
  kind: 'roster', participants, selfSessionId: self.sessionId, callId: 'room', nodeId: 'office', epoch: 1
});

function track(kind: 'audio' | 'video') {
  return { kind, stop: vi.fn(), enabled: true, readyState: 'live', muted: false };
}
type Track = ReturnType<typeof track>;
class Capture {
  constructor(private tracks: Track[] = []) {}
  getTracks() { return this.tracks.slice(); }
  getAudioTracks() { return this.tracks.filter(item => item.kind === 'audio'); }
  getVideoTracks() { return this.tracks.filter(item => item.kind === 'video'); }
  addTrack(item: Track) { this.tracks.push(item); }
  removeTrack(item: Track) { this.tracks = this.tracks.filter(t => t !== item); }
}

function setup(beforeOffer?: () => Promise<void>) {
  const handlers: ((event: ChatLiveEvent) => void)[] = [];
  const stop = vi.fn(), send = vi.fn().mockResolvedValue(undefined);
  const transport = {
    sendChatCall: send, chatCallsSupported: vi.fn(() => true),
    watchChatEvents: vi.fn(async (_chat: ChatDTO, handler: (event: ChatLiveEvent) => void) => {
      handlers.push(handler);
      return stop;
    })
  };
  TestBed.configureTestingModule({ providers: [ChatCallService, { provide: CALL_TRANSPORT, useValue: transport }] });
  const service = TestBed.inject(ChatCallService);
  const microphone = track('audio'), camera = track('video');
  const getUserMedia = vi.fn().mockResolvedValue(new Capture([microphone]));
  const room = { clientId: 'client', bundle: () => 'local', destroy: vi.fn(), reconcile: vi.fn(),
    accept: vi.fn(), decrypt: vi.fn(),
    exists: vi.fn().mockResolvedValue(false), memberIds: vi.fn().mockResolvedValue(['client', 'other']),
    verificationCode: vi.fn().mockResolvedValue('room-code'), encrypt: vi.fn().mockResolvedValue('signal') };
  const create = vi.spyOn(ChatCallMls, 'create').mockResolvedValue(room as unknown as ChatCallMls);
  const connections: Connection[] = [];
  class Connection {
    connectionState = 'new';
    signalingState = 'stable';
    localDescription: RTCSessionDescriptionInit | null = null;
    remoteDescription: RTCSessionDescriptionInit | null = null;
    onicecandidate?: (event: { candidate: { toJSON(): RTCIceCandidateInit } | null }) => void;
    onconnectionstatechange?: () => void;
    ontrack?: (event: { track: Track }) => void;
    close = vi.fn(() => { this.connectionState = 'closed'; });
    replaceTrack = vi.fn();
    replaceAudio = vi.fn();
    transceivers = ['audio', 'video'].map(kind => ({
      direction: 'recvonly', receiver: { track: { kind } },
      sender: { replaceTrack: kind === 'audio' ? this.replaceAudio : this.replaceTrack }
    }));
    getTransceivers = () => this.transceivers;
    addTransceiver = vi.fn();
    addIceCandidate = vi.fn();
    createOffer = vi.fn(async () => {
      if (beforeOffer) await beforeOffer();
      return { type: 'offer', sdp: 'local-offer' };
    });
    createAnswer = vi.fn(async () => ({ type: 'answer', sdp: 'local-answer' }));
    setLocalDescription = vi.fn(async (description: RTCSessionDescriptionInit) => {
      this.localDescription = description;
      this.signalingState = description.type === 'offer' ? 'have-local-offer' : 'stable';
    });
    setRemoteDescription = vi.fn(async (description: RTCSessionDescriptionInit) => {
      this.remoteDescription = description;
      this.signalingState = description.type === 'answer' ? 'stable' : 'have-remote-offer';
    });
    changeState(value: string) { this.connectionState = value; this.onconnectionstatechange!(); }
    gather(candidate: RTCIceCandidateInit | null) {
      this.onicecandidate!({ candidate: candidate && { toJSON: () => candidate } });
    }
    getStats = vi.fn().mockResolvedValue(new Map<string, object>([
      ['transport', { type: 'transport', selectedCandidatePairId: 'direct' }],
      ['direct', { localCandidateId: 'local', remoteCandidateId: 'remote' }],
      ['local', { candidateType: 'host' }], ['remote', { candidateType: 'srflx' }]
    ]));
    constructor(readonly config: RTCConfiguration) { connections.push(this); }
  }
  vi.stubGlobal('MediaStream', Capture);
  vi.stubGlobal('RTCPeerConnection', Connection);
  vi.stubGlobal('AudioContext', undefined);
  vi.stubGlobal('navigator', { mediaDevices: { getUserMedia } });
  vi.stubGlobal('isSecureContext', true);
  // The transport dispatches events synchronously but the service processes each
  // room in sequence. Observe completion of that queue instead of using sleeps.
  async function emit(call: ChatCallEvent) {
    handlers.at(-1)!({ type: 'call', chatId: chat.id, call });
    await (service as unknown as { events: Promise<void> }).events;
  }
  async function incoming() {
    await service.bindChat(chat);
    await emit(configuration);
    await emit(invite);
  }
  async function signal(payload: object, sender = remote) {
    room.decrypt.mockResolvedValueOnce({ clientId: sender.clientId, plaintext: JSON.stringify({
      chatId: chat.id, callId: 'room', senderSessionId: sender.sessionId, targetSessionId: self.sessionId, ...payload
    }) });
    await emit({ kind: 'signal', callId: 'room', senderSessionId: sender.sessionId, data: 'incoming' });
  }
  return { service, handlers, stop, send, transport, room, microphone, camera, getUserMedia, emit, incoming, connections, signal, create };
}

afterEach(() => {
  TestBed.resetTestingModule();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe('Chat call lifecycle', () => {
  it('only watches supported chats, ignores stale room events and requests configuration after reconnect', async () => {
    const { service, handlers, stop, send, transport, emit } = setup();
    transport.chatCallsSupported.mockReturnValueOnce(false);
    await service.bindChat(chat);
    expect(transport.watchChatEvents).not.toHaveBeenCalled();
    await service.bindChat({ ...chat, id: 'old' });
    await service.bindChat(chat);
    expect(stop).toHaveBeenCalledOnce();
    handlers[0]({ type: 'call', chatId: 'old', call: invite });
    handlers[1]({ type: 'call', chatId: 'wrong', call: invite });
    await emit(configuration);
    expect(service.status()).toBe('idle');
    expect(service.title()).toBe('Group');
    expect(service.nodes().map(node => node.id)).toEqual(['direct', 'office']);
    expect(service.selectedNode()).toBe('office');
    expect(service.available()).toBe(true);
    handlers[1]({ type: 'disconnected', chatId: chat.id });
    expect(service.available()).toBe(false);
    expect(service.error()).toBe('chat.call.error.signaling');
    handlers[1]({ type: 'reconnected', chatId: chat.id });
    expect(send).toHaveBeenLastCalledWith(chat, { action: 'configuration' });
    await service.bindChat(null);
    expect(stop).toHaveBeenCalledTimes(2);
    expect(service.nodes()).toEqual([]);
    expect(service.title()).toBe('');
    expect(service.error()).toBeNull();
  });

  it('declines only the first pending invitation and permits another after that room ends', async () => {
    const { service, send, incoming, emit } = setup();
    await incoming();
    expect(service.status()).toBe('incoming');
    expect(service.open()).toBe(true);
    await emit({ ...invite, callId: 'other' });
    service.decline();
    expect(send).toHaveBeenLastCalledWith(chat, { action: 'decline', callId: 'room' });
    expect(service.status()).toBe('idle');
    expect(service.open()).toBe(false);
    await emit({ kind: 'ended', callId: 'room' });
    await emit({ ...invite, callId: 'next' });
    expect(service.status()).toBe('incoming');
    service.decline();
    expect(send).toHaveBeenLastCalledWith(chat, { action: 'decline', callId: 'next' });
  });

  it('prevents capture without availability, browser support or a configured node', async () => {
    const { service, incoming, emit, getUserMedia } = setup();
    await service.join(false);
    await incoming();
    await emit({ kind: 'availability', available: false });
    await service.join(false);
    expect(service.error()).toBeNull();
    await emit({ kind: 'availability', available: true });
    vi.stubGlobal('isSecureContext', false);
    await service.join(false);
    expect(service.error()).toBe('chat.call.error.browser');
    vi.stubGlobal('isSecureContext', true);
    service.nodes.set([]);
    await service.join(false);
    expect(service.error()).toBe('chat.call.error.node');
    expect(getUserMedia).not.toHaveBeenCalled();
  });

  it('starts silent, obeys moderator mute and stops local media even if leave cannot be sent', async () => {
    const { service, send, incoming, emit, microphone, room, getUserMedia } = setup();
    await incoming();
    await service.join(false);
    await service.join(false);
    expect(getUserMedia).toHaveBeenCalledOnce();
    expect(microphone.enabled).toBe(false);
    expect(service.status()).toBe('waiting');
    expect(send).toHaveBeenLastCalledWith(chat, { action: 'join', callId: 'room', video: false,
      bundle: 'local', clientId: 'client', nodeId: 'office' });
    await service.moderate('peer', true);
    expect(send).toHaveBeenCalledTimes(2);
    await emit(roster(self, remote));
    expect(service.isSelfCoordinator()).toBe(true);
    expect(service.canModerate()).toBe(true);
    expect(room.reconcile).toHaveBeenCalledWith([self, remote]);
    expect(service.tiles()).toMatchObject([{ id: 'peer', name: 'Sam', state: 'connecting', imageUrl: '/sam.jpg' }]);
    service.toggleMute();
    expect(microphone.enabled).toBe(true);
    await emit(roster({ ...self, mutedByAdmin: true }, remote));
    service.toggleMute();
    expect(microphone.enabled).toBe(false);
    expect(service.adminMuted()).toBe(true);
    await service.moderate('peer', true);
    expect(send).toHaveBeenLastCalledWith(chat, { action: 'mute', targetSessionId: 'peer', callId: 'room', muted: true });
    await emit({ kind: 'declined', callId: 'room' });
    expect(service.notice()).toBe('chat.call.notice.declined');
    send.mockRejectedValueOnce(new Error('offline'));
    await service.close();
    expect(microphone.stop).toHaveBeenCalledOnce();
    expect(room.destroy).toHaveBeenCalledOnce();
    expect(service.localStream()).toBeNull();
    expect(service.open()).toBe(false);
    expect(service.adminMuted()).toBe(false);
    expect(service.notice()).toBeNull();
    expect(service.participants()).toEqual([]);
  });

  it('rejects capture completed after closing and never publishes the late microphone', async () => {
    const { service, incoming, microphone, room, getUserMedia, send } = setup();
    await incoming();
    let grant!: (stream: Capture) => void;
    getUserMedia.mockReturnValueOnce(new Promise<Capture>(resolve => { grant = resolve; }));
    const join = service.join(false);
    await Promise.resolve();
    expect(service.status()).toBe('preparing');
    expect(getUserMedia).toHaveBeenCalledOnce();
    await service.close();
    grant(new Capture([microphone]));
    await join;
    expect(microphone.stop).toHaveBeenCalledOnce();
    expect(room.destroy).toHaveBeenCalledOnce();
    expect(send).toHaveBeenCalledOnce();
    expect(service.localStream()).toBeNull();
    expect(service.status()).toBe('idle');
  });

  it.each(['NotAllowedError', 'NotReadableError', 'NotFoundError', 'AbortError'])('releases the room after %s during capture', async name => {
    const { service, getUserMedia, incoming, room } = setup();
    await incoming();
    getUserMedia.mockRejectedValueOnce(new DOMException('capture failed', name));
    await service.join(true);
    expect(getUserMedia).toHaveBeenCalledWith(expect.objectContaining({ video: expect.objectContaining({ width: { ideal: 640 } }) }));
    expect(service.error()).toBe(name === 'AbortError' ? 'chat.call.error.signaling' : 'chat.call.error.media');
    expect(service.localStream()).toBeNull();
    expect(room.destroy).toHaveBeenCalledOnce();
    expect(service.status()).toBe('idle');
  });

  it('limits playback volume and displays camera streams only for visible, opted-in participants', async () => {
    const { service, incoming, emit, room, connections, getUserMedia, camera } = setup();
    await incoming();
    await service.join(false);
    room.exists.mockResolvedValue(true);
    await emit(roster(remote, self));
    expect(service.isSelfCoordinator()).toBe(false);
    expect(service.status()).toBe('connecting');
    expect(service.verificationCode()).toBe('room-code');
    expect(service.tiles()[0].video).toBe(false);
    const connection = connections[0];
    connection.ontrack!({ track: track('audio') });
    connection.connectionState = 'connected';
    connection.onconnectionstatechange!();
    await Promise.resolve();
    expect(service.status()).toBe('active');
    service.setVolume(80);
    service.setVolume(25, 'peer');
    service.setVolume(Number.NaN, 'peer');
    expect(service.playbackVolume('peer')).toBe(0.2);
    service.setVolume(120);
    service.setVolume(-1, 'peer');
    expect(service.playbackVolume('peer')).toBe(0);
    expect(service.playbackVolume('other')).toBe(1);
    service.togglePeerMute('peer');
    expect(service.peerMuted()['peer']).toBe(true);
    await service.setVisibleVideoPeers(['peer']);
    expect(service.tiles()[0].video).toBe(true);
    await service.toggleReceivingVideo('peer');
    expect(service.tiles()[0]).toMatchObject({ allowsVideo: false, cameraOn: true, video: false });
    await service.toggleReceivingVideo('peer');
    expect(service.tiles()[0].video).toBe(true);
    getUserMedia.mockResolvedValueOnce(new Capture([camera]));
    await service.toggleCamera();
    expect(connection.replaceTrack).toHaveBeenLastCalledWith(camera);
    expect(service.cameraOff()).toBe(false);
    await service.toggleCamera();
    expect(connection.replaceTrack).toHaveBeenLastCalledWith(null);
    expect(camera.stop).toHaveBeenCalledOnce();
    expect(service.cameraOff()).toBe(true);
    room.memberIds.mockResolvedValueOnce(['client']);
    await emit(roster(self));
    expect(connection.close).toHaveBeenCalledOnce();
    expect(service.remotes()).toEqual([]);
    expect(service.peerMuted()).toEqual({});
    expect(service.peerReceiveVideo()).toEqual({});
    expect(service.peerVolumes()).toEqual({});
    await service.close();
  });

  it('stops late video permission results after hangup and prevents duplicate camera requests', async () => {
    const { service, incoming, camera, getUserMedia } = setup();
    await incoming();
    await service.join(false);
    let grant!: (value: Capture) => void;
    getUserMedia.mockReturnValueOnce(new Promise<Capture>(resolve => { grant = resolve; }));
    const pending = service.toggleCamera();
    await service.toggleCamera();
    expect(service.cameraPending()).toBe(true);
    expect(getUserMedia).toHaveBeenCalledTimes(2);
    await service.close();
    grant(new Capture([camera]));
    await pending;
    expect(camera.stop).toHaveBeenCalledOnce();
    expect(service.cameraPending()).toBe(false);
    expect(service.localStream()).toBeNull();
  });

  it('releases capture and reports signaling failure when membership never arrives', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const { service, incoming, microphone, send } = setup();
    await incoming();
    await service.join(false);
    await vi.advanceTimersByTimeAsync(19_999);
    expect(service.status()).toBe('waiting');
    await vi.advanceTimersByTimeAsync(1);
    expect(service.status()).toBe('idle');
    expect(service.error()).toBe('chat.call.error.signaling');
    expect(microphone.stop).toHaveBeenCalledOnce();
    expect(send).toHaveBeenLastCalledWith(chat, { action: 'leave', callId: 'room' });
  });
});

describe('Chat call transport and media recovery', () => {
  it('disposes late subscriptions without configuring the previous chat or overriding the new title', async () => {
    const { service, transport, send } = setup();
    const stale = vi.fn();
    let finish!: (stop: typeof stale) => void;
    const pending = new Promise<typeof stale>(resolve => { finish = resolve; });
    transport.watchChatEvents.mockReturnValueOnce(pending);
    const old = service.bindChat({ ...chat, id: 'previous', title: 'Old' });
    await Promise.resolve();
    expect(transport.watchChatEvents).toHaveBeenCalledOnce();
    await service.bindChat(chat);
    finish(stale);
    await old;
    expect(stale).toHaveBeenCalledOnce();
    expect(send).toHaveBeenCalledExactlyOnceWith(chat, { action: 'configuration' });
    expect(service.title()).toBe('Group');
    await service.bindChat(null);
  });

  it('keeps only the latest synchronous bind and recovers after a failed configuration request', async () => {
    const { service, send, emit, handlers, transport } = setup();
    send.mockRejectedValueOnce(new Error('offline'));
    await Promise.all([service.bindChat({ ...chat, id: 'previous' }), service.bindChat(chat)]);
    expect(transport.watchChatEvents).toHaveBeenCalledOnce();
    expect(service.error()).toBe('chat.call.error.signaling');
    expect(service.available()).toBe(false);
    handlers[0]({ type: 'reconnected', chatId: chat.id });
    await emit({ kind: 'configuration', nodes: [{ id: 'direct', label: 'Direct', urls: [] }], available: true });
    expect(service.available()).toBe(true);
    expect(service.selectedNode()).toBe('direct');
    await emit(configuration);
    expect(service.selectedNode()).toBe('direct');
    await service.bindChat(null);
  });

  it('reports reconnection failures and does not request local media for a closed conversation', async () => {
    const { service, getUserMedia, send, handlers } = setup();
    await service.bindChat(chat);
    send.mockRejectedValueOnce(new Error('gone'));
    handlers[0]({ type: 'reconnected', chatId: chat.id });
    await Promise.resolve();
    expect(service.error()).toBe('chat.call.error.signaling');
    await service.bindChat(null);
    service.show();
    expect(service.open()).toBe(true);
    expect(service.error()).toBeNull();
    expect(getUserMedia).not.toHaveBeenCalled();
    service.decline();
    expect(service.open()).toBe(false);
    expect(send).toHaveBeenCalledTimes(2);
  });

  it('preserves audio on camera permission failure and clears capture on a call-level error', async () => {
    const { service, incoming, emit, microphone, getUserMedia } = setup();
    await incoming();
    service.show();
    expect(getUserMedia).not.toHaveBeenCalled();
    await service.join(false);
    service.resumeAudio();
    getUserMedia.mockRejectedValueOnce(new Error('camera unavailable'));
    await service.toggleCamera();
    expect(service.cameraOff()).toBe(true);
    expect(service.cameraPending()).toBe(false);
    expect(service.error()).toBe('chat.call.error.media');
    expect(microphone.stop).not.toHaveBeenCalled();
    await emit({ kind: 'error', error: 'closed' });
    expect(microphone.stop).toHaveBeenCalledOnce();
    expect(service.error()).toBe('chat.call.error.signaling');
    expect(service.localStream()).toBeNull();
    expect(service.status()).toBe('idle');
    await service.close();
  });

  it('reports moderator transport failure without pretending the remote user has been silenced', async () => {
    const { service, incoming, emit, send } = setup();
    await incoming();
    await service.join(false);
    await emit(roster(self, remote));
    send.mockRejectedValueOnce(new Error('offline'));
    await service.moderate(remote.sessionId, true);
    expect(service.error()).toBe('chat.call.error.signaling');
    expect(service.tiles()[0]).toMatchObject({ mutedByAdmin: false });
    await service.close();
  });
});

const localIce = { candidate: 'candidate:1 1 UDP 42 192.0.2.1 6000 typ host' };
const publicIce = { candidate: 'candidate:2 1 UDP 40 192.0.2.2 6100 typ srflx' };
const relayIce = { candidate: 'candidate:3 1 UDP 10 192.0.2.3 6200 typ relay' };
const offer = { type: 'offer', sdp: 'remote-offer' };

async function connectedRoom(member = remote, video = false) {
  const instance = setup();
  const { incoming, service, getUserMedia, microphone, camera, room, emit, connections } = instance;
  await incoming();
  if (video) getUserMedia.mockResolvedValueOnce(new Capture([microphone, camera]));
  await service.join(video);
  room.exists.mockResolvedValue(true);
  await emit(roster(member, self));
  return { ...instance, connection: connections[0] };
}

describe('Direct call negotiation', () => {
  it('ignores a newer server event kind and continues receiving known signals for the same room', async () => {
    const {service, room, signal, connection, emit} = await connectedRoom();
    // Call events arrive from JSON and may come from a newer signaling server.
    await emit(JSON.parse('{"type":"call","kind":"network-quality","callId":"room","senderSessionId":"peer"}'));
    expect(room.decrypt).not.toHaveBeenCalled();
    expect(connection.close).not.toHaveBeenCalled();
    await signal({candidate: publicIce});
    await signal({description: offer});
    expect(connection.addIceCandidate).toHaveBeenCalledExactlyOnceWith(publicIce);
    expect(service.error()).toBeNull();
    await service.close();
  });

  it('removes departed peers and relinquishes moderation on an empty room roster', async () => {
    const {service, emit, connection, room} = await connectedRoom();
    await emit(roster({...self, mutedByAdmin: true}, remote));
    expect(service.adminMuted()).toBe(true);
    expect(service.isSelfCoordinator()).toBe(true);
    await emit(roster());
    expect(connection.close).toHaveBeenCalledOnce();
    expect(service.tiles()).toEqual([]);
    expect(service.adminMuted()).toBe(false);
    expect(service.isSelfCoordinator()).toBe(false);
    expect(service.verificationCode()).toBe('');
    expect(room.destroy).not.toHaveBeenCalled();
    await service.close();
  });

  it('surfaces a browser rejection of a remote offer with no SDP without losing local audio', async () => {
    const {service, signal, connection, microphone} = await connectedRoom();
    connection.setRemoteDescription.mockRejectedValueOnce(new Error('Missing description'));
    await signal({description: {type: 'offer'}});
    expect(connection.setRemoteDescription).toHaveBeenCalledWith({type: 'offer'});
    expect(connection.createAnswer).not.toHaveBeenCalled();
    expect(service.tiles()[0]).toMatchObject({state: 'failed', error: 'chat.call.error.secure'});
    expect(microphone.stop).not.toHaveBeenCalled();
    await service.close();
  });

  it('does not send partial signaling when the browser has rolled back its local answer', async () => {
    const {service, signal, connection, room} = await connectedRoom();
    connection.setLocalDescription.mockResolvedValueOnce(undefined);
    await signal({description: offer});
    expect(connection.createAnswer).toHaveBeenCalledOnce();
    expect(room.encrypt).not.toHaveBeenCalled();
    expect(service.tiles()[0]).toMatchObject({state: 'failed', error: 'chat.call.error.secure'});
    await service.close();
  });

  it('caps early network candidates per peer and ignores a late offer after the peer is closed', async () => {
    const { service, signal, connection, microphone } = await connectedRoom();
    for (let index = 0; index < 256; index++) {
      await signal({ candidate: { candidate: 'candidate:1 1 UDP 42 192.0.2.1 ' + (6000 + index) + ' typ host' } });
    }
    expect(connection.close).not.toHaveBeenCalled();
    await signal({ candidate: publicIce });
    expect(connection.close).toHaveBeenCalledOnce();
    expect(service.tiles()[0]).toMatchObject({ state: 'failed', error: 'chat.call.error.secure' });
    await signal({ description: offer });
    expect(connection.setRemoteDescription).not.toHaveBeenCalled();
    expect(connection.addIceCandidate).not.toHaveBeenCalled();
    expect(microphone.stop).not.toHaveBeenCalled();
    await service.close();
  });

  it('closes the room if the selected STUN node disappears before the first peer joins', async () => {
    const { service, incoming, room, emit, connections, microphone } = setup();
    await incoming();
    await service.join(false);
    room.exists.mockResolvedValue(true);
    await emit({ kind: 'configuration', available: true, nodes: [{ id: 'direct', label: 'Direct', urls: [] }] });
    await emit(roster(remote, self));
    expect(service.error()).toBe('chat.call.error.secure');
    expect(service.status()).toBe('idle');
    expect(connections).toHaveLength(0);
    expect(microphone.stop).toHaveBeenCalledOnce();
  });

  it('continues answering with audio when the camera track is removed before the remote video request', async () => {
    const { service, connection, signal } = await connectedRoom(remote, true);
    const stream = service.localStream()!;
    const camera = stream.getVideoTracks()[0];
    camera.stop();
    stream.removeTrack(camera);
    await signal({ receiveVideo: true });
    expect(connection.replaceTrack).toHaveBeenCalledWith(null);
    await signal({ description: offer });
    expect(connection.createAnswer).toHaveBeenCalledOnce();
    expect(connection.close).not.toHaveBeenCalled();
    await service.close();
  });

  it('associates the local tracks with the offered sections, buffers early ICE and sends the answer before local candidates', async () => {
    const { service, signal, connection, microphone, camera, room, send } = await connectedRoom(remote, true);
    expect(connection.config).toEqual({ iceTransportPolicy: 'all', iceServers: [{ urls: ['stun:example.invalid'] }] });
    expect(connection.addTransceiver).not.toHaveBeenCalled();
    connection.gather(null);
    connection.gather(relayIce);
    connection.gather(localIce);
    await signal({ candidate: publicIce });
    expect(connection.addIceCandidate).not.toHaveBeenCalled();
    await signal({ description: offer });
    expect(connection.setRemoteDescription).toHaveBeenCalledExactlyOnceWith(offer);
    expect(connection.addIceCandidate).toHaveBeenCalledExactlyOnceWith(publicIce);
    expect(connection.replaceAudio).toHaveBeenCalledWith(microphone);
    expect(connection.replaceTrack).toHaveBeenCalledWith(camera);
    expect(connection.getTransceivers().map(track => track.direction)).toEqual(['sendrecv', 'sendrecv']);
    expect(connection.replaceAudio).toHaveBeenCalledBefore(connection.createAnswer);
    expect(connection.replaceTrack).toHaveBeenCalledBefore(connection.createAnswer);
    const context = { chatId: chat.id, callId: 'room', senderSessionId: 'self', targetSessionId: 'peer' };
    expect(room.encrypt.mock.calls.map(([payload]) => payload)).toEqual([
      { ...context, receiveVideo: false }, { ...context, description: { type: 'answer', sdp: 'local-answer' } },
      { ...context, camera: true }, { ...context, candidate: localIce }
    ]);
    expect(send).toHaveBeenLastCalledWith(chat, { action: 'signal', callId: 'room', targetSessionId: 'peer', data: 'signal' });
    connection.gather(publicIce);
    await signal({ candidate: localIce });
    expect(connection.addIceCandidate).toHaveBeenLastCalledWith(localIce);
    expect(room.encrypt).toHaveBeenLastCalledWith({ ...context, candidate: publicIce });
    await service.close();
    expect(connection.close).toHaveBeenCalledOnce();
    expect(camera.stop).toHaveBeenCalledOnce();
  });

  it('creates media sections on the offerer only, retries its pending offer after a roster update and ignores a repeated answer', async () => {
    const later = { ...remote, sessionId: 'visitor' };
    const { service, signal, connection, microphone, room, emit } = await connectedRoom(later);
    expect(connection.addTransceiver.mock.calls).toEqual([[microphone, { direction: 'sendrecv' }], ['video', { direction: 'sendrecv' }]]);
    expect(connection.createOffer).toHaveBeenCalledOnce();
    const outbound = room.encrypt.mock.calls.slice();
    expect(outbound[1][0]).toMatchObject({ targetSessionId: 'visitor', description: { type: 'offer', sdp: 'local-offer' } });
    await emit(roster(later, self));
    expect(room.encrypt.mock.calls.slice(3)).toEqual(outbound);
    const description = { type: 'answer', sdp: 'remote-answer' };
    await signal({ description }, later);
    await signal({ description }, later);
    expect(connection.setRemoteDescription).toHaveBeenCalledExactlyOnceWith(description);
    connection.changeState('connected');
    await emit(roster(later, self));
    expect(service.status()).toBe('active');
    expect(room.encrypt).toHaveBeenCalledTimes(6);
    await service.close();
  });

  it('honors remote video opt-out through an offer, a local camera grant and a new opt-in', async () => {
    const { signal, service, connection, getUserMedia, camera, room } = await connectedRoom();
    await signal({ receiveVideo: false });
    await signal({ description: offer });
    getUserMedia.mockResolvedValueOnce(new Capture([camera]));
    await service.toggleCamera();
    expect(connection.replaceTrack.mock.calls).toEqual([[null], [null], [null]]);
    await signal({ receiveVideo: true });
    expect(connection.replaceTrack).toHaveBeenLastCalledWith(camera);
    await service.setVisibleVideoPeers(['peer']);
    expect(service.tiles()[0].video).toBe(true);
    const count = room.encrypt.mock.calls.length;
    await service.setVisibleVideoPeers(['peer']);
    await signal({ camera: false });
    expect(service.tiles()[0]).toMatchObject({ cameraOn: false, video: false });
    expect(room.encrypt).toHaveBeenCalledTimes(count);
    await service.close();
  });

  it('waits for membership to converge but keeps an authenticated early offer from a known participant', async () => {
    const { service, room, emit, incoming, signal, connections } = setup();
    await incoming();
    await service.join(false);
    room.exists.mockResolvedValue(true);
    room.memberIds.mockResolvedValueOnce(['other']);
    await emit(roster(remote, self));
    expect(service.verificationCode()).toBe('');
    expect(connections).toEqual([]);
    await signal({ description: offer });
    expect(connections[0].createAnswer).toHaveBeenCalledOnce();
    await emit(roster(remote, self));
    expect(connections).toHaveLength(1);
    expect(service.verificationCode()).toBe('room-code');
    await service.close();
  });

  it('ignores unknown sessions, older epochs and signals for other recipients', async () => {
    const { service, room, emit, signal, connection } = await connectedRoom();
    const event: ChatCallEvent = { kind: 'signal', callId: 'room', senderSessionId: 'peer', data: 'incoming' };
    await emit({ ...event, callId: 'previous' });
    await emit({ ...event, senderSessionId: 'unknown' });
    room.exists.mockResolvedValueOnce(false);
    await emit(event);
    expect(room.decrypt).not.toHaveBeenCalled();
    room.decrypt.mockResolvedValueOnce(null);
    await emit(event);
    await signal({ description: offer, targetSessionId: 'someone' });
    expect(connection.setRemoteDescription).not.toHaveBeenCalled();
    expect(connection.close).not.toHaveBeenCalled();
    expect(service.status()).toBe('connecting');
    await service.close();
  });

  it.each([
    ['different chat', { chatId: 'other', camera: false }],
    ['different call', { callId: 'different', camera: false }],
    ['different sender', { senderSessionId: 'other', camera: false }],
    ['unrecognized payload', {}],
    ['relay candidate', { candidate: relayIce }],
    ['incomplete candidate', { candidate: {} }],
    ['relay in description', { description: { type: 'offer', sdp: 'a=' + relayIce.candidate } }],
    ['unsupported description', { description: { type: 'rollback' } }]
  ] as const)('closes only the offending peer on %s', async (_label, payload) => {
    const { service, signal, connection, microphone } = await connectedRoom();
    await signal(payload);
    expect(connection.close).toHaveBeenCalledOnce();
    expect(connection.setRemoteDescription).not.toHaveBeenCalled();
    expect(connection.addIceCandidate).not.toHaveBeenCalled();
    expect(service.tiles()[0]).toMatchObject({ state: 'failed', error: 'chat.call.error.secure', cameraOn: true });
    expect(service.status()).toBe('waiting');
    expect(microphone.stop).not.toHaveBeenCalled();
    await service.close();
  });

  it('does not trust an authenticated sender mapped to a different participant', async () => {
    const { service, room, emit, connection } = await connectedRoom();
    room.decrypt.mockResolvedValueOnce({ clientId: 'unrelated', plaintext: '{}' });
    await emit({ kind: 'signal', callId: 'room', senderSessionId: 'peer', data: 'incoming' });
    expect(connection.close).toHaveBeenCalledOnce();
    expect(service.tiles()[0].error).toBe('chat.call.error.secure');
    await service.close();
  });

  it.each(['missing', 'local relay', 'remote relay', 'stats unavailable'])('rejects an unverified media path (%s)', async mode => {
    const { service, connection } = await connectedRoom();
    const stats = new Map<string, object>([
      ['transport', { type: 'transport', selectedCandidatePairId: mode === 'missing' ? undefined : 'pair' }],
      ['pair', { localCandidateId: 'local', remoteCandidateId: 'remote' }],
      ['local', { candidateType: mode === 'local relay' ? 'relay' : 'host' }],
      ['remote', { candidateType: mode === 'remote relay' ? 'relay' : 'srflx' }]
    ]);
    if (mode === 'stats unavailable') connection.getStats.mockRejectedValueOnce(new Error('offline'));
    else connection.getStats.mockResolvedValueOnce(stats);
    connection.changeState('connected');
    await Promise.resolve();
    expect(service.tiles()[0]).toMatchObject({ state: 'failed', error: 'chat.call.error.direct' });
    expect(connection.close).toHaveBeenCalledOnce();
    await service.close();
  });

  it.each(['new', 'disconnected', 'failed'])('enforces a bounded wait for the %s connection state', async state => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const { connection, service } = await connectedRoom();
    if (state !== 'new') {
      connection.changeState('connected');
      await Promise.resolve();
      expect(service.status()).toBe('active');
      connection.changeState(state);
    }
    if (state !== 'failed') {
      await vi.advanceTimersByTimeAsync(state === 'new' ? 29_999 : 14_999);
      expect(service.status()).toBe('connecting');
      expect(connection.close).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
    }
    expect(service.tiles()[0]).toMatchObject({ state: 'failed', error: 'chat.call.error.direct' });
    expect(connection.close).toHaveBeenCalledOnce();
    await service.close();
  });

  it('reports a peer-level send failure without stopping capture or retrying video on a closed peer', async () => {
    const { service, send, microphone, connection } = await connectedRoom();
    send.mockRejectedValueOnce(new Error('offline'));
    await service.toggleReceivingVideo('peer');
    expect(service.tiles()[0].error).toBe('chat.call.error.signaling');
    expect(connection.close).toHaveBeenCalledOnce();
    expect(microphone.stop).not.toHaveBeenCalled();
    const count = send.mock.calls.length;
    await service.toggleReceivingVideo('peer');
    expect(send).toHaveBeenCalledTimes(count);
    await service.close();
  });
});

describe('Call membership and transport acknowledgements', () => {
  const bundle: CallMlsCommit = { commit: 'joining', welcome: 'welcome', members: [self.clientId, remote.clientId] };
  const membership: ChatCallEvent = {
    kind: 'mls', callId: 'room', senderSessionId: remote.sessionId, epoch: 2, data: JSON.stringify(bundle)
  };

  it('accepts a coordinator welcome, then an ordered commit, and starts peers only after joining the group', async () => {
    const { service, incoming, room, emit, connections } = setup();
    await incoming();
    await service.join(false);
    await emit(roster(remote, self));
    expect(connections).toHaveLength(0);
    await emit({ ...membership, data: JSON.stringify({ commit: 'previous', members: [remote.clientId] }) });
    expect(room.accept).not.toHaveBeenCalled();
    room.accept.mockImplementation(() => room.exists.mockResolvedValue(true));
    await emit({ ...membership, epoch: 3 });
    expect(room.accept).toHaveBeenCalledExactlyOnceWith(bundle);
    await emit({ ...membership, epoch: 4, data: JSON.stringify({ commit: 'update', members: bundle.members }) });
    expect(room.accept).toHaveBeenCalledTimes(2);
    expect(connections).toHaveLength(1);
    expect(service.verificationCode()).toBe('room-code');
    await service.close();
  });

  it.each([
    ['unexpected epoch', { ...membership, epoch: 3 }],
    ['wrong coordinator', { ...membership, senderSessionId: self.sessionId }],
    ['unknown member', { ...membership, data: JSON.stringify({ members: ['unknown'] }) }],
    ['missing member list', { ...membership, data: '{}' }],
    ['removal of our active session', { ...membership, data: JSON.stringify({ members: [remote.clientId] }) }],
    ['replacement client ID', roster({ ...remote, clientId: 'other-client' }, self)],
    ['replacement bundle', roster({ ...remote, bundle: 'other-bundle' }, self)]
  ] as const)('leaves and clears the room on %s', async (_label, event) => {
    const { service, microphone, emit, room, connection } = await connectedRoom();
    await emit(event);
    expect(service.error()).toBe('chat.call.error.secure');
    expect(service.status()).toBe('idle');
    expect(service.verificationCode()).toBe('');
    expect(service.participants()).toEqual([]);
    expect(room.accept).not.toHaveBeenCalled();
    expect(room.destroy).toHaveBeenCalledOnce();
    expect(connection.close).toHaveBeenCalledOnce();
    expect(microphone.stop).toHaveBeenCalledOnce();
  });

  it.each(['accepted', 'wrong epoch', 'transport rejected', 'server error', 'timeout', 'cancelled'])(
    'waits for the server to accept the coordinator commit (%s)', async mode => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      const { service, incoming, room, handlers, create, emit, send } = setup();
      await incoming();
      await service.join(false);
      const commit = create.mock.calls[0][1];
      await expect(commit(bundle)).rejects.toThrow('MLS coordinator required');
      room.reconcile.mockImplementationOnce(() => commit(bundle));
      if (mode === 'transport rejected') send.mockRejectedValueOnce(new Error('offline'));
      const pending = emit(roster(self, remote));
      await vi.advanceTimersByTimeAsync(0);
      expect(send).toHaveBeenCalledWith(chat, { action: 'commit', epoch: 1, data: JSON.stringify(bundle), callId: 'room' });
      expect(room.exists).not.toHaveBeenCalled();
      const push = (call: ChatCallEvent) => handlers[0]({ type: 'call', chatId: chat.id, call });
      if (mode === 'timeout') {
        await vi.advanceTimersByTimeAsync(9_999);
        expect(room.destroy).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(1);
      } else if (mode === 'cancelled') await service.close();
      else if (mode === 'server error') push({ kind: 'error', error: 'failed' });
      else if (mode === 'accepted' || mode === 'wrong epoch') push({ kind: 'committed', callId: 'room', epoch: mode === 'accepted' ? 2 : 3 });
      await pending;
      if (mode === 'accepted') {
        expect(room.exists).toHaveBeenCalledOnce();
        expect(service.error()).toBeNull();
        await service.close();
      } else {
        expect(room.exists).not.toHaveBeenCalled();
        expect(service.status()).toBe('idle');
        expect(service.error()).toBe(mode === 'cancelled' ? null : 'chat.call.error.secure');
      }
      expect(room.destroy).toHaveBeenCalledOnce();
    });
});

describe('Media ownership across call changes', () => {
  it('keeps only live unmuted speakers, including when a moderator mutes the remote participant', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    const { service, incoming, room, emit, connections, microphone } = setup();
    const disconnect = vi.fn(), resume = vi.fn().mockResolvedValue(undefined), close = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal('AudioContext', class {
      state = 'running';
      sampleRate = 48_000;
      resume = resume;
      close = close;
      createMediaStreamSource() { return { connect: vi.fn(), disconnect }; }
      createAnalyser() {
        return {
          frequencyBinCount: 1024, disconnect,
          getFloatTimeDomainData: (data: Float32Array) => data.fill(0.4),
          getByteFrequencyData: (data: Uint8Array) => data.fill(255)
        };
      }
    });
    await incoming();
    await service.join(false);
    room.exists.mockResolvedValue(true);
    await emit(roster(remote, self));
    const audio = track('audio');
    connections[0].ontrack!({ track: track('video') });
    connections[0].ontrack!({ track: audio });
    const sample = (...expected: string[]) => {
      vi.advanceTimersByTime(100);
      expect(service.activeSpeakers()).toEqual(new Set(expected));
      expect(Object.keys(service.audioLevels()).sort()).toEqual(expected.sort());
    };
    sample('peer');
    service.toggleMute();
    sample('self', 'peer');
    audio.muted = true;
    sample('self');
    audio.muted = false;
    microphone.muted = true;
    sample('peer');
    microphone.muted = false;
    audio.readyState = 'ended';
    sample('self');
    audio.readyState = 'live';
    await emit(roster({ ...remote, mutedByAdmin: true }, self));
    sample('self');
    microphone.readyState = 'ended';
    sample();
    service.resumeAudio();
    expect(resume).toHaveBeenCalledTimes(3);
    await service.close();
    expect(close).toHaveBeenCalledOnce();
    expect(disconnect).toHaveBeenCalledTimes(4);
    sample();
  });

  it('releases delayed group creation after hangup without prompting for media', async () => {
    const { incoming, service, create, room, getUserMedia } = setup();
    let finish!: () => void;
    create.mockReturnValueOnce(new Promise<ChatCallMls>(resolve => {
      finish = () => resolve(room as unknown as ChatCallMls);
    }));
    await incoming();
    const joining = service.join(false);
    await service.close();
    finish();
    await joining;
    expect(getUserMedia).not.toHaveBeenCalled();
    expect(room.destroy).toHaveBeenCalledOnce();
    expect(service.status()).toBe('idle');
    expect(service.error()).toBeNull();
  });

  it('does not publish an error from a microphone prompt rejected after closing the room', async () => {
    const { service, incoming, getUserMedia } = setup();
    let deny!: (error: Error) => void;
    getUserMedia.mockReturnValueOnce(new Promise((_resolve, reject) => { deny = reject; }));
    await incoming();
    const joining = service.join(false);
    await Promise.resolve();
    await service.close();
    deny(new DOMException('Denied', 'NotAllowedError'));
    await joining;
    expect(service.open()).toBe(false);
    expect(service.error()).toBeNull();
  });

  it('opens outgoing audio with a generated call ID, using an empty ICE list in direct mode', async () => {
    const { service, emit, getUserMedia, send, room, connections } = setup();
    await service.bindChat(chat);
    await emit({ kind: 'configuration', available: true, nodes: [{ id: 'direct', label: 'Direct', urls: [] }] });
    await service.join(false);
    const callId = send.mock.calls[1][1].callId;
    expect(callId).toBeTruthy();
    expect(send.mock.calls[1][1]).toMatchObject({ action: 'join', nodeId: 'direct', video: false });
    expect(getUserMedia).toHaveBeenCalledWith(expect.objectContaining({ video: false }));
    room.exists.mockResolvedValue(true);
    await emit({ kind: 'roster', callId, nodeId: 'direct', participants: [remote, self], selfSessionId: self.sessionId, epoch: 0 });
    expect(connections[0].config.iceServers).toEqual([]);
    await service.close();
    expect(send).toHaveBeenLastCalledWith(chat, { action: 'leave', callId });
  });

  it('cancels a late verification result when closing and never establishes the obsolete connection', async () => {
    const { service, incoming, room, connections, emit } = setup();
    await incoming();
    await service.join(false);
    room.exists.mockResolvedValue(true);
    let resolveCode!: (code: string) => void;
    let started!: () => void;
    const requested = new Promise<void>(resolve => { started = resolve; });
    room.verificationCode.mockImplementationOnce(() => {
      started();
      return new Promise<string>(resolve => { resolveCode = resolve; });
    });
    const receiving = emit(roster(remote, self));
    await requested;
    await service.close();
    resolveCode('old-code');
    await receiving;
    expect(service.verificationCode()).toBe('');
    expect(connections).toHaveLength(0);
    expect(service.status()).toBe('idle');
  });

  it('does not recreate a removed peer while decoding its late camera announcement', async () => {
    const { service, room, connections, emit } = await connectedRoom();
    let release!: () => void, started!: () => void;
    const requested = new Promise<void>(resolve => { started = resolve; });
    room.decrypt.mockImplementationOnce(() => {
      started();
      return new Promise(resolve => {
        release = () => resolve({ clientId: remote.clientId, plaintext: JSON.stringify({
          chatId: chat.id, callId: 'room', senderSessionId: 'peer', targetSessionId: 'self', camera: true
        }) });
      });
    });
    const receiving = emit({ kind: 'signal', callId: 'room', senderSessionId: 'peer', data: 'announcement' });
    await requested;
    await service.close();
    release();
    await receiving;
    expect(connections).toHaveLength(1);
    expect(service.remotes()).toEqual([]);
    expect(service.status()).toBe('idle');
  });

  it('keeps a second peer active after the first connection fails and releases both on hangup', async () => {
    const { service, incoming, room, connections, emit, signal } = setup();
    const guest = { ...remote, userId: 'unknown', sessionId: 'guest', clientId: 'guest-client' };
    await incoming();
    await service.join(false);
    room.exists.mockResolvedValue(true);
    room.memberIds.mockResolvedValue(['client', 'other', 'guest-client']);
    await emit(roster(remote, self, guest));
    connections[1].changeState('connected');
    await signal({ camera: false });
    connections[0].changeState('failed');
    expect(service.status()).toBe('active');
    expect(service.tiles()).toMatchObject([
      { id: 'peer', state: 'failed', error: 'chat.call.error.direct', cameraOn: false },
      { id: 'guest', state: 'connected', name: '', initials: '', imageUrl: null, cameraOn: true }
    ]);
    await service.close();
    expect(connections.every(pc => pc.connectionState === 'closed')).toBe(true);
    expect(service.tiles()).toEqual([]);
  });
});

describe('Call media and transport shutdown', () => {
  function pendingOperation() {
    let entered!: () => void;
    let finish!: () => void;
    let fail!: (error: Error) => void;
    const started = new Promise<void>(resolve => { entered = resolve; });
    const result = new Promise<void>((resolve, reject) => { finish = resolve; fail = reject; });
    return { started, finish, fail, run: () => { entered(); return result; } };
  }

  it('drops queued video preferences and late ICE notifications when the room closes', async () => {
    const {service, signal, connection, room, send} = await connectedRoom();
    await signal({description: offer});
    room.encrypt.mockClear();
    send.mockClear();
    const update = service.toggleReceivingVideo(remote.sessionId);
    await service.close();
    connection.gather(localIce);
    await update;
    expect(room.encrypt).not.toHaveBeenCalled();
    expect(send).toHaveBeenCalledExactlyOnceWith(chat, {action: 'leave', callId: 'room'});
    expect(service.status()).toBe('idle');
    expect(service.remotes()).toEqual([]);
  });

  it('ignores a delayed disconnect notification from a closed connection', async () => {
    vi.useFakeTimers();
    const {service, connection} = await connectedRoom();
    await service.close();
    connection.changeState('disconnected');
    await vi.advanceTimersByTimeAsync(15_000);
    expect(service.status()).toBe('idle');
    expect(service.error()).toBeNull();
    expect(service.tiles()).toEqual([]);
  });

  it('settles a cancelled coordinator operation only once when the transport rejects late', async () => {
    const {service, room, incoming, create, send, emit} = setup();
    await incoming();
    await service.join(false);
    const operation = pendingOperation();
    send.mockImplementationOnce(operation.run);
    const commit = create.mock.calls[0][1];
    room.reconcile.mockImplementationOnce(() => commit({commit: 'join', welcome: 'new', members: ['client', 'other']}));
    const joining = emit(roster(self, remote));
    await operation.started;
    await service.close();
    operation.fail(new Error('The previous transport closed'));
    await joining;
    expect(service.status()).toBe('idle');
    expect(service.error()).toBeNull();
    expect(room.destroy).toHaveBeenCalledOnce();
  });

  it('keeps the new chat available if configuration for the previous conversation fails late', async () => {
    const { service, send, handlers } = setup();
    const previous = pendingOperation();
    send.mockImplementationOnce(previous.run);
    const binding = service.bindChat(chat);
    await previous.started;
    const next = { ...chat, id: 'later', title: 'Second room' };
    await service.bindChat(next);
    handlers[1]({ type: 'call', chatId: next.id, call: configuration });
    handlers[1]({ type: 'ack', chatId: next.id, messageId: 'message' });
    previous.fail(new Error('Closed'));
    await binding;
    expect(service.title()).toBe(next.title);
    expect(service.available()).toBe(true);
    expect(service.error()).toBeNull();
    await service.close();
  });

  it('ignores a delayed room error and acknowledgement after hanging up', async () => {
    const { service, emit, microphone, send } = await connectedRoom();
    await service.close();
    send.mockClear();
    await emit({ kind: 'error', error: 'closed' });
    await emit({ kind: 'committed', callId: 'room', epoch: 2 });
    expect(service.status()).toBe('idle');
    expect(service.error()).toBeNull();
    expect(service.open()).toBe(false);
    expect(microphone.stop).toHaveBeenCalledOnce();
    expect(send).not.toHaveBeenCalled();
  });

  it.each(['start', 'stop', 'rejected'])('discards a pending camera %s when hangup closes the sender', async mode => {
    const { service, send, connection, camera, getUserMedia } = await connectedRoom(remote, mode === 'stop');
    if (mode !== 'stop') getUserMedia.mockResolvedValueOnce(new Capture([camera]));
    const replacement = pendingOperation();
    connection.replaceTrack.mockImplementationOnce(replacement.run);
    const toggle = service.toggleCamera();
    await replacement.started;
    expect(service.cameraPending()).toBe(true);
    expect(connection.replaceTrack).toHaveBeenCalledWith(mode === 'stop' ? null : camera);
    await service.close();
    send.mockClear();
    if (mode === 'rejected') replacement.fail(new Error('Sender closed'));
    else replacement.finish();
    await toggle;
    expect(camera.stop).toHaveBeenCalled();
    expect(service.localStream()).toBeNull();
    expect(service.cameraPending()).toBe(false);
    expect(service.cameraOff()).toBe(true);
    expect(service.error()).toBeNull();
    expect(send).not.toHaveBeenCalled();
  });

  it('can toggle the local camera before the caller offers any media sections', async () => {
    const { service, connection, camera, getUserMedia, signal } = await connectedRoom();
    connection.transceivers = [];
    getUserMedia.mockResolvedValueOnce(new Capture([camera]));
    await signal({ receiveVideo: true });
    await service.toggleCamera();
    expect(service.cameraOff()).toBe(false);
    expect(service.localStream()?.getVideoTracks()).toEqual([camera]);
    await service.toggleCamera();
    expect(service.cameraOff()).toBe(true);
    expect(camera.stop).toHaveBeenCalledOnce();
    expect(connection.replaceTrack).not.toHaveBeenCalled();
    expect(service.error()).toBeNull();
    await service.close();
  });

  it('does not publish an in-flight local offer after the caller has hung up', async () => {
    const pending = pendingOperation();
    const { service, incoming, room, send, connections, emit } = setup(pending.run);
    await incoming();
    await service.join(false);
    room.exists.mockResolvedValue(true);
    const accepting = emit(roster(self, { ...remote, sessionId: 'visitor' }));
    await pending.started;
    await service.close();
    send.mockClear();
    pending.finish();
    await accepting;
    expect(connections[0].close).toHaveBeenCalledOnce();
    expect(send).not.toHaveBeenCalled();
    expect(room.encrypt).not.toHaveBeenCalled();
    expect(service.remotes()).toEqual([]);
    expect(service.status()).toBe('idle');
  });

  it('does not send an answer or buffered ICE when the room closes during local description setup', async () => {
    const { connection, service, signal, send } = await connectedRoom();
    const pending = pendingOperation();
    connection.setLocalDescription.mockImplementationOnce(pending.run);
    connection.gather(localIce);
    const received = signal({ description: offer });
    await pending.started;
    await service.close();
    send.mockClear();
    pending.finish();
    await received;
    expect(send).not.toHaveBeenCalled();
    expect(service.remotes()).toEqual([]);
    expect(service.status()).toBe('idle');
  });

  it.each(['verified', 'unavailable'])('ignores a late %s route check for a closed connection', async result => {
    const { connection, service } = await connectedRoom();
    const pending = pendingOperation();
    const stats = await connection.getStats();
    connection.getStats.mockImplementationOnce(async () => { await pending.run(); return stats; });
    connection.changeState('connecting');
    expect(connection.close).not.toHaveBeenCalled();
    connection.changeState('connected');
    await pending.started;
    await service.close();
    if (result === 'verified') pending.finish();
    else pending.fail(new Error('Peer closed'));
    await Promise.resolve();
    await Promise.resolve();
    expect(service.status()).toBe('idle');
    expect(service.remotes()).toEqual([]);
    expect(service.error()).toBeNull();
    expect(connection.close).toHaveBeenCalledOnce();
  });
});
