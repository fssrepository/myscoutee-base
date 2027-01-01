import assert from 'node:assert/strict';
import test from 'node:test';

test('release notices only check existing deliveries for primary operator accounts', async () => {
  const prior = process.env.OPERATOR_USER;
  process.env.OPERATOR_USER = ' Operator@Example.org ';
  try {
    const { notify } = await import('../domain/notifications/releases.mjs');
    const keys = [];
    const tables = {
      users: { find(query, { projection }) {
        assert.equal(query.operator, true);
        assert.equal(query.status.$ne, 'D');
        assert.ok(query.email.$in.includes('operator@example.org'));
        assert.equal(projection.workspaceGroupId, 1);
        return [{ userId: 'child', workspaceGroupId: 'g' }, {}, { userId: 'owner', workspaceGroupId: ' ' }];
      } },
      notificationOutbox: { async findOne({ _id }) { keys.push(_id); return { _id }; } },
    };
    await notify({}, null, ' ');
    await notify({}, { collection: name => tables[name] }, 'v2');
    assert.deepEqual(keys, ['role:release-available:v2:owner']);
  } finally {
    if (prior === undefined) delete process.env.OPERATOR_USER;
    else process.env.OPERATOR_USER = prior;
  }
});
