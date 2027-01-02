from pymongo.errors import OperationFailure


async def ensure_rule_index(db):
    await db.notificationOutbox.create_index(
        [("collapseKey", 1), ("status", 1)], name="notification_outbox_collapse_status"
    )
    rules = db.notificationRuleConfigs
    await rules.create_index([("baseGroupId", 1), ("ruleKey", 1)], name="notification_rule_group_key", unique=True)
    previous = "notification_rule_config_rule_key"
    if previous in await rules.index_information():
        try:
            await rules.drop_index(previous)
        except OperationFailure as error:
            # Another worker may have retired the same index after the lookup.
            if error.code != 27:
                raise
