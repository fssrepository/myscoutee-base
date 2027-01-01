import dgram from 'node:dgram';
import { randomBytes, randomUUID, createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { isChatAdmin, requireChat } from './chats.mjs';

export const calls = 'activities:chat:calls';
const lua = readFileSync(new URL('../../../resources/chat/call.lua', import.meta.url), 'utf8');
const sha = createHash('sha1').update(lua).digest('hex');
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
  constructor(req) {
    this.req = req;
  }
  async dispatch(data) {
    const req = this.req,
      redis = req.server.redis,
      chat = req.query.chatId,
      demo = String(req.demo),
      user = req.chatUser;
    const admin = isChatAdmin(user);
    const opts = {
      keys: ['call:' + demo + ':' + chat, calls],
      arguments: [demo, chat, this.id, user.userId, String(admin), JSON.stringify(data)],
    };
    try {
      return await redis.evalSha(sha, opts);
    } catch (err) {
      if (!err.message.startsWith('NOSCRIPT')) throw err;
      return redis.eval(lua, opts);
    }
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
