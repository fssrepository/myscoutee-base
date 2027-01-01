import assert from 'node:assert/strict';
import test from 'node:test';
import { mergeVotes, removeVotes, voters } from '../domain/chat/polls.mjs';

const poll = (yes, no) => ({
  id: 'vote', type: 'poll', title: 'Choose',
  description: JSON.stringify({ options: [null, { id: 'yes', votes: yes }, { id: 'no', votes: no }, { id: 'maybe' }] }),
});
const a = { userId: 'a', name: 'Alex' }, b = { userId: 'b' }, c = { userId: 'c' };

test('only replace the voting member, including when another vote is hidden', () => {
  const image = { id: 'other', type: 'image' };
  const old = poll([a, c], [b]);
  const stored = [image, { ...old, id: 'second' }, old];
  const visible = removeVotes(old, id => id === 'a');
  assert.deepEqual(visible, poll([c], [b]));
  const submitted = { ...poll([b, { userId: 'forged' }], []), title: 'Replaced' };
  const next = mergeVotes(stored, [image, submitted], 'b');
  assert.deepEqual(next, [image, stored[1], poll([a, c, b], [])]);
  assert.deepEqual(voters([next[2]]), ['a', 'c', 'b']);
  assert.deepEqual(voters(next), ['a', 'c', 'b']);
  assert.deepEqual(mergeVotes(next, [poll([], [])], 'b')[2], poll([a, c], []));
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
