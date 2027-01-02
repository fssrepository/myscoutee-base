import assert from 'node:assert/strict';
import test from 'node:test';
import { ensureMediaIndexes } from '../domain/chat/indexes.mjs';
import { ensureRuleIndex } from '../domain/notifications/indexes.mjs';

test('chat searches use sparse URL and preview indexes only', async () => {
  let received;
  const db = { collection(name) {
    assert.equal(name, 'chatMessages');
    return { async createIndexes(indexes) { received = indexes; } };
  } };
  await ensureMediaIndexes(db);
  assert.deepEqual(received, [
    { key: { 'attachments.url': 1 }, name: 'media_attachments_url', sparse: true },
    { key: { 'attachments.previewUrl': 1 }, name: 'media_attachments_previewUrl', sparse: true },
  ]);
});

test('a scoped unique rule key must be in place before removing the legacy key', async () => {
  const previous = 'notification_rule_config_rule_key';
  for (const step of ['create', 'inspect', 'drop', 'migrated', 'concurrent', 'ok']) {
    const calls = [];
    const failure = new Error(step);
    function record(action) {
      calls.push(action);
      if (step === action) throw failure;
    }
    const rules = {
      async createIndex(key, options) {
        assert.deepEqual(Object.entries(key), [['baseGroupId', 1], ['ruleKey', 1]]);
        assert.deepEqual(options, { name: 'notification_rule_group_key', unique: true });
        record('create');
      },
      async indexExists(name) {
        assert.equal(name, previous);
        record('inspect');
        return step !== 'migrated';
      },
      async dropIndex(name) {
        assert.equal(name, previous);
        record('drop');
        if (step === 'concurrent') throw Object.assign(new Error('gone'), { code: 27 });
      },
    };
    const run = ensureRuleIndex({ collection(name) {
      if (name === 'notificationOutbox') return {
        async createIndex(key, options) {
          assert.deepEqual(Object.entries(key), [['collapseKey', 1], ['status', 1]]);
          assert.deepEqual(options, { name: 'notification_outbox_collapse_status' });
          record('pending');
        },
      };
      assert.equal(name, 'notificationRuleConfigs');
      return rules;
    } });
    if (['create', 'inspect', 'drop'].includes(step)) await assert.rejects(run, failure);
    else await run;
    assert.equal(calls.shift(), 'pending');
    assert.deepEqual(calls, ['create', 'inspect', 'drop'].slice(0, { create: 1, inspect: 2, migrated: 2 }[step] ?? 3));
  }
});
