export async function ensureRuleIndex(db) {
  await db.collection('notificationOutbox').createIndex(
    { collapseKey: 1, status: 1 }, { name: 'notification_outbox_collapse_status' },
  );
  const rules = db.collection('notificationRuleConfigs');
  await rules.createIndex({ baseGroupId: 1, ruleKey: 1 }, { name: 'notification_rule_group_key', unique: true });
  const previous = 'notification_rule_config_rule_key';
  if (await rules.indexExists(previous)) {
    try {
      await rules.dropIndex(previous);
    } catch (error) {
      // Another worker may have retired the same index after the lookup.
      if (error.code !== 27) throw error;
    }
  }
}
