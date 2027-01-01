import assert from 'node:assert/strict';
import test from 'node:test';
import { mergeVotes, removeVotes, voters } from '../domain/chat/polls.mjs';

import { fixture } from './support/chat-rooms.mjs';
import { pollView, preparePolls } from '../domain/chat/messages.mjs';

const poll = (yes, no) => ({
  id: 'vote', type: 'poll', title: 'Choose',
  description: JSON.stringify({ options: [null, { id: 'yes', votes: yes }, { id: 'no', votes: no }, { id: 'maybe' }] }),
});
const a = { userId: 'a', name: 'Alex' }, b = { userId: 'b' }, c = { userId: 'c' };

test('votes use verified profiles on write and hide unavailable names on read', async t => {
  const { db, rows, reads } = fixture(t);
  rows.users = [
    { userId: 'a', name: ' 🌍 Alex Smith ', gender: ' Female ', images: [null, ' photo '] },
    { userId: 'b', gender: 'system', initials: 'SYS' }, { userId: 'c', name: 'Carol' },
    { userId: 'd', status: 'd' }, { userId: 'e', profileStatus: 'DELETED' },
  ];
  const original = poll([{ ...a, name: 'Fake', imageUrl: 'fake' }, b, c], ['d', 'e', 'f'].map(userId => ({ userId, name: 'private' })));
  const [saved] = await preparePolls(db, [original]);
  assert.deepEqual(reads, [['users', { userId: { $in: ['a', 'b', 'c', 'd', 'e', 'f'] } }]]);
  const [, yes, no] = JSON.parse(saved.description).options;
  assert.deepEqual(yes.votes, [
    { userId: 'a', name: '🌍 Alex Smith', initials: '🌍S', gender: 'woman', imageUrl: 'photo' },
    { userId: 'b', name: 'b', initials: 'SYS', gender: 'system', imageUrl: '' },
    { userId: 'c', name: 'Carol', initials: 'CA', gender: 'man', imageUrl: '' },
  ]);
  const people = new Map(rows.users.map(u => [u.userId, u]));
  const shown = JSON.parse(pollView(original, people, id => id === 'a').description).options;
  assert.deepEqual(shown[1].votes, [b, c]);
  assert.deepEqual(shown[2].votes, no.votes);
  for (const { userId, ...fields } of no.votes)
    assert.deepEqual(fields, { name: 'Deleted user', initials: 'DU', gender: 'deleted', imageUrl: '' });
  rows.users = new Error('read');
  assert.deepEqual(await preparePolls(db, [poll([], [])]), [poll([], [])]);
  await assert.rejects(preparePolls(db, [original]), /read/);
});

test('only replace the voting member, including when another vote is hidden', () => {
  const image = { id: 'other', type: 'image' };
  const old = poll([a, c], [b]);
  const stored = [image, { ...old, id: 'second' }, old];
  const visible = removeVotes(old, id => id === 'a');
  assert.deepEqual(visible, poll([c], [b]));
  const escaped = { ...old, description: old.description.replace('"a"', '"\\u0061"') };
  assert.deepEqual(removeVotes(escaped, id => id === 'a'), visible);
  const submitted = { ...poll([b, { userId: 'forged' }], []), title: 'Replaced' };
  const next = mergeVotes(stored, [image, submitted], 'b');
  assert.deepEqual(next, [image, stored[1], poll([a, c, b], [])]);
  assert.deepEqual(voters([next[2]]), ['a', 'c', 'b']);
  assert.deepEqual(voters(next), ['a', 'c', 'b']);
  assert.deepEqual(mergeVotes(next, [poll([], [])], 'b')[2], poll([a, c], []));
  for (const description of ['{}', '{', 'null'])
    assert.deepEqual(mergeVotes(next, [{ ...submitted, description }], 'b')[2], poll([a, c], []));
  assert.deepEqual(stored[2], poll([a, c], [b]));
  assert.deepEqual(mergeVotes(stored, [image], 'b'), [image]);
  assert.deepEqual(mergeVotes([], [submitted], 'b'), [submitted]);
});

test('legacy poll data and unchanged descriptions are retained', () => {
  for (const description of ['{', 'null', '{}', '{"options":{}}', '{"options":[1,[],{"votes":[null,{}]}]}']) {
    const item = { id: 'vote', type: 'poll', description };
    assert.deepEqual(voters([item]), []);
    assert.equal(removeVotes(item, id => id === 'x'), item);
    assert.deepEqual(mergeVotes([item], [item], 'x'), [item]);
  }
});
