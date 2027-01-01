import dgram from 'node:dgram';
import { randomBytes, randomUUID } from 'node:crypto';
import { WatchError } from 'redis';
import { isChatAdmin, requireChat } from './chats.mjs';

export const calls = 'activities:chat:calls';
let deadline = 0,
  probe;
function available() {
  if (Date.now() < deadline) return probe;
  deadline = Date.now() + 5000;
  return (probe = new Promise((resolve) => {
    const client = dgram.createSocket('udp4');
    const request = Buffer.concat([Buffer.from('000100002112a442', 'hex'), randomBytes(12)]);
    let done = false;
    const finish = (value) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      client.close();
      resolve(value);
    };
    const timer = setTimeout(() => finish(false), 800);
    client.on('error', () => finish(false));
    client.once('message', (r) =>
      finish(
        r.length >= 20 &&
          r.readUInt16BE() === 257 &&
          r.readUInt16BE(2) <= r.length - 20 &&
          r.subarray(4, 20).equals(request.subarray(4)),
      ),
    );
    client.connect(3478, process.env.CHAT_CALL_STUN_HEALTH_HOST || 'stun', () => {
      if (!done) client.send(request);
    });
  }));
}
function nodes(req) {
  const list = (process.env.CHAT_CALL_STUN_URLS || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  const defaultNode = !list.length;
  if (defaultNode) {
    const host = req.hostname?.replace(/^\[|\]$/g, '');
    if (!host) return [];
    list.push('stun:' + (host.includes(':') ? '[' + host + ']' : host) + ':' + (process.env.CHAT_CALL_STUN_PORT || 3478));
  }
  if (list.some((s) => !/^stuns?:[A-Za-z0-9.\[\]:-]+$/.test(s))) return [];
  return list.map((url, i) => ({ id: 'owned-' + i, urls: [url], label: defaultNode ? 'MyScoutee' : url }));
}
export class Call {
  id = randomUUID();
  count = 0;
  minute = 0;
  joined = false;
  closed = false;
  constructor(req, pool) {
    this.req = req;
    this.pool = pool;
  }

  transition(room, data) {
    const { action, callId, clientId, nodeId, targetSessionId, muted, bundle } = data;
    const chatId = this.req.query.chatId;
    const userId = this.req.chatUser.userId;
    const moderator = isChatAdmin(this.req.chatUser);
    const packets = [];
    const publish = (kind, targets, except, senderSessionId = null, payload = null) => {
      const frame = {
        type: 'call', chatId, kind, callId: room.id, video: room.video, nodeId: room.node,
        epoch: room.epoch, senderSessionId, data: payload,
      };
      if (kind === 'roster') frame.participants = room.participants;
      packets.push({ chatId, targets, except, frame });
    };
    const members = () => Object.fromEntries(room.participants.map(p => [p.sessionId, true]));
    if (action === 'configuration') {
      packets.push({ chatId, targets: { [this.id]: true }, frame: { type: 'call', chatId, kind: action, nodes: data.nodes, available: data.available } });
      if (room) publish('invite', { [this.id]: true });
      return { packets };
    }
    const valid = id => typeof id === 'string' && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(id);
    if (action !== 'disconnect' && (!valid(callId) || (room && room.id !== callId))) return;
    const created = !room;
    const current = room?.participants.find(p => p.sessionId === this.id);
    if (action === 'join') {
      if (!valid(clientId) || typeof bundle !== 'string' || bundle.length > 8192 || !/^[a-zA-Z0-9+/]+={0,2}$/.test(bundle)) return;
      const video = data.video ?? false;
      if (typeof video !== 'boolean') return;
      room ??= { id: callId, node: nodeId, video, epoch: 0, participants: [], muted: {} };
      if (room.node !== nodeId || (!current && room.participants.length >= 16)) return;
      if (room.participants.some(p => p.clientId === clientId && p.sessionId !== this.id)) return;
      if (current) {
        if (current.clientId !== clientId || current.userId !== userId || current.bundle !== bundle ||
            current.video !== video || current.moderator !== moderator) return;
      } else {
        room.participants.push({ sessionId: this.id, userId, bundle, clientId, video, moderator });
      }
    } else if (room && action === 'decline') {
      publish('declined', members(), undefined, this.id);
      return { packets };
    } else if (!current) return;
    else if (action === 'leave' || action === 'disconnect') {
      room.participants = room.participants.filter(p => p !== current);
      if (!room.participants.length) {
        publish('ended');
        return { room: null, packets };
      }
    } else {
      const target = room.participants.find(p => p.sessionId === targetSessionId);
      if (action === 'mute') {
        if (!moderator || !target || target.userId === userId || typeof muted !== 'boolean') return;
        room.muted = { ...room.muted, [target.userId]: muted };
      } else {
        if (typeof data.data !== 'string' || data.data.length > 49152) return;
        if (action === 'commit') {
          if (current !== room.participants[0] || data.epoch !== room.epoch) return;
          room.epoch++;
          publish('mls', members(), this.id, this.id, data.data);
          publish('committed', { [this.id]: true });
          return { room, packets };
        }
        if (action !== 'signal' || !target || target === current) return;
        publish('signal', members(), this.id, this.id, data.data);
        return { refresh: true, packets };
      }
    }
    for (const p of room.participants) p.mutedByAdmin = room.muted[p.userId] === true;
    publish('roster', members());
    if (created) publish('invite', undefined, this.id, this.id);
    return { room, packets };
  }

  async dispatch(data) {
    const demo = String(this.req.demo);
    const key = 'call:' + demo + ':' + this.req.query.chatId;
    return this.pool.execute(async redis => {
      for (let attempt = 0; attempt < 16; attempt++) {
        await redis.watch(key);
        try {
          const result = this.transition(JSON.parse(await redis.get(key)), data);
          if (!result) return false;
          const [seconds] = await redis.sendCommand(['TIME']);
          const tx = redis.multi();
          if (result.room === null) tx.del(key);
          else if (result.room) tx.set(key, JSON.stringify(result.room), { EX: 7200 });
          else if (result.refresh) tx.expire(key, 7200);
          for (const packet of result.packets) {
            tx.addCommand(['XADD', calls, 'MINID', '~', (seconds - 30) * 1000 + '-0', '*', 'payload', JSON.stringify(packet), 'demo', demo]);
          }
          await tx.expire(calls, 45).exec();
          return true;
        } catch (error) {
          if (!(error instanceof WatchError)) throw error;
        } finally {
          if (redis.isWatching) await redis.unwatch();
        }
      }
      return false;
    });
  }
  async receive(data) {
    const minute = Math.floor(Date.now() / 60000);
    if (minute !== this.minute) {
      this.minute = minute;
      this.count = 0;
    }
    if (this.closed || ++this.count > 512 || !data?.action || data.action === 'disconnect') return false;
    const req = this.req,
      chatId = req.query.chatId;
    await requireChat(req.db, req.chatUser, chatId);
    if (['configuration', 'join'].includes(data.action)) {
      const list = nodes(req);
      if (!list.length) return false;
      const up = await available();
      if (data.action === 'configuration') data = { action: 'configuration', nodes: list, available: up };
      else if (!up || !list.some((n) => n.id === data.nodeId)) return false;
    }
    const ok = await this.dispatch(data);
    if (ok && ['join', 'leave'].includes(data.action)) this.joined = data.action === 'join';
    return !!ok;
  }
  async close() {
    if (this.closed) return;
    this.closed = true;
    if (this.joined) await this.dispatch({ action: 'disconnect' });
  }
  async frame(packet) {
    if (this.closed || packet.except === this.id || (packet.targets && !packet.targets[this.id])) return null;
    await requireChat(this.req.db, this.req.chatUser, this.req.query.chatId);
    return packet.frame.kind === 'roster' ? { ...packet.frame, selfSessionId: this.id } : packet.frame;
  }
}
