import Fastify from 'fastify';
import { MongoServerError } from 'mongodb';
import { chats } from '../../domain/chat/chats.mjs';

export function fixture(t) {
  const app = Fastify();
  t.after(() => app.close());
  const owner = { userId: 'b', contactRequestsPending: 1, blockedUserIds: [' z ', null, ''] };
  const rows = { chatAccess: [], users: [], writes: [], options: [] };
  const reads = [];
  const db = {
    client: { withSession: run => run({ withTransaction: write => write({}) }) },
    collection: name => ({
      aggregate(pipeline) {
        reads.push([name, pipeline]);
        return { next: async () => rows[name][0] };
      },
      find(query, options) {
        reads.push([name, query]);
        if (rows[name] instanceof Error) throw rows[name];
        if (options?.sort) {
          rows.options.push(options);
          return { toArray: async () => rows[name].slice() };
        }
        if (options?.session) return { toArray: async () => [owner, { userId: 'a' }] };
        if (name === 'chats') return { toArray: async () => query.id ? rows.latest ?? rows.chats : rows.chats };
        if (name === 'users' && rows.writes.length && rows.updated) return rows.updated;
        return rows[name];
      },
      async countDocuments(query) {
        rows.counted = query;
        if (rows.total == null) throw new Error('Unexpected count');
        return rows.total;
      },
      async updateOne(key, change, options) {
        rows.writes.push({ key, change, options });
        if (rows.failWrite === rows.writes.length) throw new MongoServerError({ message: 'write' });
        return { matchedCount: rows.conflict === rows.writes.length ? 0 : 1 };
      },
      async findOne(query, options) {
        reads.push([name, query]);
        if (rows[name] instanceof Error) throw rows[name];
        if (name === 'chatAccess') return rows.current;
        if (name === 'users') return (options?.projection?.devices && rows.writes.length && rows.updated ? rows.updated : rows.users).find(u =>
          u.userId === query.userId && !u.blockedUserIds?.includes(query.blockedUserIds?.$ne));
        if (rows.chats instanceof Error) throw rows.chats;
        return rows.chats.find(r => r.id === query.id);
      },
    }),
  };
  app.addHook('onRequest', async req => { req.db = db; req.delegated = owner; });
  chats(app);
  return { app, owner, rows, reads, db };
}
