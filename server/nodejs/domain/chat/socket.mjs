import { randomUUID } from 'node:crypto';
import { presence } from '../notifications/chat.mjs';
import { Call, calls } from './calls.mjs';
import { message } from '../localization/bundle.mjs';
import { prod, text, fail } from '../../common/bootstrap.mjs';
import { identify } from '../accounts/session.mjs';
import { profileStrings } from './access.mjs';
import { chatInitials, requireChat } from './chats.mjs';
import { gender, mark, publish, stream, write } from './messages.mjs';

const origins = new Set(
  (
    process.env.WEBSOCKET_ALLOWED_ORIGIN_PATTERNS ||
    (prod
      ? 'https://localhost,https://127.0.0.1,http://localhost:8080,http://127.0.0.1:8080'
      : 'http://localhost,http://localhost:4200,https://localhost,https://localhost:4200')
  ).split(/[,; ]+/),
);
const room = (demo, chatId) => String(demo) + ':' + chatId;
function socketSender(ws) {
  let pending = 0;
  return (payload) => {
    if (ws.readyState !== 1) return;
    if (pending >= 128) return ws.terminate();
    pending++;
    try {
      ws.send(payload, (error) => {
        pending--;
        if (error) ws.terminate();
      });
    } catch {
      ws.terminate();
    }
  };
}

function socketFrame(type, chatId) {
  return { type, chatId, read: null, typing: null, message: null, messageId: null, clientId: null, error: null };
}

export function frame(event, uid, variants = new Map()) {
  const { type, chatId, viewerMessages, recipientIds, ...message } = event;
  if (recipientIds && recipientIds[uid] !== true) return null;
  const mine = uid === event.senderId;
  const custom = viewerMessages && Object.hasOwn(viewerMessages, uid);
  if (!custom && variants.has(mine)) return variants.get(mine);
  const result = socketFrame(type, chatId);
  if (['read', 'typing'].includes(type)) {
    const data = { userId: event.senderId, userInitials: event.senderInitials, userGender: event.senderGender };
    result[type] =
      type === 'read'
        ? {
            ...data,
            userImageUrl: event.senderImageUrl,
            messageIds: event.messageIds,
            readAtIso: event.readAtIso,
            unread: event.unread,
          }
        : { ...data, userName: event.senderName, typing: event.typing };
  } else result.message = custom ? viewerMessages[uid] : { ...message, mine };
  const encoded = JSON.stringify(result);
  if (!custom) variants.set(mine, encoded);
  return encoded;
}
export async function receive(req, user, chatId, data) {
  let action = text(data, 'type').toLowerCase();
  if (['typing', 'read'].includes(action)) {
    const { viewer, copies, actor } = await requireChat(req.db, user, chatId);
    user = actor;
    if (action === 'typing') {
      const name = text(user, 'name') || user.userId;
      await publish(req, {
        type: 'typing',
        chatId,
        senderId: user.userId,
        senderName: name,
        senderInitials: chatInitials(user, name),
        senderGender: gender(text(user, 'gender')),
        typing: data.typing === true,
      }, copies);
    } else {
      const ids = [...new Set(profileStrings(data.messageIds))];
      if (ids.length) {
        const rows = await req.db
          .collection('chatMessages')
          .find({ chatId, id: { $in: ids } })
          .toArray();
        await mark(req, user, viewer, rows, false, '', copies);
      }
    }
  } else if (['', 'message', 'edit', 'delete', 'pin', 'reaction', 'attachments'].includes(action)) {
    if (action === '' || action === 'message') {
      if (!text(data, 'text') && !data.attachments?.length) return;
      action = 'send';
    }
    const saved = await write(req, user, chatId, data, action, text(data, 'messageId'), text(data, 'clientId'));
    return { ...socketFrame('ack', chatId), message: saved, messageId: saved.id, clientId: saved.clientId };
  }
}
export function socket(app) {
  // WATCH is connection-scoped. Never share a watched connection with another request.
  const callPool = app.redis.createPool({ minimum: 0 });
  callPool.on('error', err => console.error('Chat call', err.code));
  app.addHook('onReady', async () => { await callPool.connect(); });
  app.addHook('onClose', async () => { callPool.destroy(); });
  const rooms = new Map();
  let reader;
  async function consume() {
    const connection = app.redis.duplicate();
    reader = connection;
    connection.on('error', (err) => console.error('Chat stream', err.code));
    try {
      const cursors = [stream, calls].map((key) => ({ key, id: String(Date.now()) + '-0' }));
      await connection.connect();
      while (rooms.size && reader === connection) {
        const result = await connection.xRead(cursors, { BLOCK: 10000, COUNT: 100 });
        for (const batch of result || [])
          for (const entry of batch.messages) {
            cursors[batch.name === stream ? 0 : 1].id = entry.id;
            const { demo, payload } = entry.message;
            if (demo !== 'true' && demo !== 'false') continue;
            let event;
            try {
              event = JSON.parse(payload);
            } catch {
              continue;
            }
            if (typeof event?.chatId !== 'string') continue;
            const clients = rooms.get(room(demo, event.chatId));
            if (!clients) continue;
            const variants = new Map();
            for (const [ws, { uid, call, send }] of clients) {
              if (batch.name === calls) {
                try {
                  const frame = await call.frame(event);
                  if (frame) send(JSON.stringify(frame));
                } catch {
                  ws.close(1008);
                }
                continue;
              }
              const encoded = frame(event, uid, variants);
              if (encoded) send(encoded);
            }
          }
      }
    } catch (err) {
      if (reader === connection && rooms.size) console.error('Chat reader', err.name);
    } finally {
      if (connection.isOpen) connection.destroy();
      if (reader === connection) {
        reader = undefined;
        setTimeout(() => {
          if (rooms.size && !reader) void consume();
        }, 1000);
      }
    }
  }
  app.get(
    '/activities/chats/ws',
    {
      websocket: true,
      preValidation: async (req) => {
        if (req.headers.origin && !origins.has(req.headers.origin)) fail(403);
        const query = req.raw.url.slice(req.raw.url.indexOf('?') + 1);
        if (/;|%(?![\da-f]{2})/i.test(query)) fail(400);
        req.query.chatId = new URLSearchParams(query.replaceAll('+', '%2B')).get('chatId')?.trim();
        if (!req.query.chatId) fail(400);
        req.chatProfile = await identify(req);
        req.chatUser = (await requireChat(req.db, req.chatProfile, req.query.chatId)).actor;
        if (!req.ws) fail(426);
      },
    },
    (ws, req) => {
      const user = req.chatUser,
        chatId = req.query.chatId;
      const key = room(req.demo, chatId);
      if (!rooms.has(key)) rooms.set(key, new Map());
      const call = new Call(req, callPool);
      const send = socketSender(ws);
      rooms.get(key).set(ws, { uid: user.userId, call, send });
      if (!reader) void consume();
      const socketId = randomUUID();
      const join = () => presence(req, chatId, 'join', user.userId, socketId).catch(() => ws.close(1011));
      const heartbeat = setInterval(join, 30000);
      let next = join();
      ws.on('message', (raw, binary) => {
        if (binary) return ws.close(1003);
        if (raw.length > 65536) return ws.close(1009);
        let data;
        next = next
          .then(async () => {
            data = JSON.parse(raw.toString());
            if (!data || typeof data !== 'object' || Array.isArray(data)) fail(400);
            if (text(data, 'type').toLowerCase() === 'call') {
              if (!(await call.receive(data.call)))
                send(
                  JSON.stringify({
                    type: 'call',
                    kind: 'error',
                    chatId,
                    error: await message(req, 'chat.call.error.signaling'),
                  }),
                );
            } else {
              const ack = await receive(req, req.chatProfile, chatId, data);
              if (ack) send(JSON.stringify(ack));
            }
          })
          .catch(async () => {
            if (ws.readyState === 1)
              send(JSON.stringify({
                ...socketFrame('error', chatId),
                clientId: text(data, 'clientId') || null,
                messageId: text(data, 'messageId') || null,
                error: await message(req, 'chat.send.failed'),
              }));
          });
      });
      ws.on('close', () => {
        clearInterval(heartbeat);
        void presence(req, chatId, 'leave', user.userId, socketId).catch(() => {});
        void next.then(() => call.close()).catch(() => {});
        const clients = rooms.get(key);
        clients.delete(ws);
        if (!clients.size) rooms.delete(key);
        if (!rooms.size) {
          const current = reader;
          reader = undefined;
          if (current?.isOpen) current.destroy();
        }
      });
    },
  );
}
