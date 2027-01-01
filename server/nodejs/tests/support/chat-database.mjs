import assert from 'node:assert/strict';

export function chatDatabase(...replies) {
  const calls = [];
  const session = { withTransaction: run => run() };
  const db = {
    client: { withSession: run => run(session) },
    collection: name => {
      const call = (op, args) => {
        assert.equal(args.pop().session, session);
        calls.push([name + '.' + op, ...args]);
        const reply = replies.shift();
        if (reply instanceof Error) throw reply;
        return reply;
      };
      return {
        countDocuments: (...args) => call('countDocuments', args),
        find: (...args) => ({ toArray: () => call('find', args) }),
        findOne: (...args) => call('findOne', args),
        updateOne: (...args) => call('updateOne', args),
        updateMany: (...args) => call('updateMany', args),
        findOneAndUpdate: (...args) => call('findOneAndUpdate', args),
      };
    },
  };
  return { calls, db };
}
