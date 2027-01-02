import unittest
from unittest.mock import AsyncMock, MagicMock

from pymongo.errors import OperationFailure

from base.domain.chat.indexes import ensure_media_indexes
from base.domain.notifications.indexes import ensure_rule_index


class IndexTests(unittest.IsolatedAsyncioTestCase):
    async def test_only_sparse_original_and_preview_keys(self):
        db = MagicMock()
        db.chatMessages.create_indexes = AsyncMock()
        await ensure_media_indexes(db)
        indexes, = db.chatMessages.create_indexes.await_args.args
        self.assertEqual([model.document for model in indexes], [
            {"key": {"attachments.url": 1}, "name": "media_attachments_url", "sparse": True},
            {"key": {"attachments.previewUrl": 1}, "name": "media_attachments_previewUrl", "sparse": True},
        ])

    async def test_scoped_rule_key_must_exist_before_previous_is_removed(self):
        previous = "notification_rule_config_rule_key"
        for step in ("create_index", "index_information", "drop_index", "migrated", "concurrent", "ok"):
            with self.subTest(step=step):
                db = MagicMock()
                db.notificationOutbox = AsyncMock()
                rules = db.notificationRuleConfigs = AsyncMock()
                rules.index_information.return_value = {} if step == "migrated" else {previous: {}}
                if step in ("create_index", "index_information", "drop_index"):
                    getattr(rules, step).side_effect = OperationFailure(step, code=13)
                    with self.assertRaises(OperationFailure):
                        await ensure_rule_index(db)
                else:
                    if step == "concurrent":
                        rules.drop_index.side_effect = OperationFailure("gone", code=27)
                    await ensure_rule_index(db)
                db.notificationOutbox.create_index.assert_awaited_once_with(
                    [("collapseKey", 1), ("status", 1)], name="notification_outbox_collapse_status"
                )
                rules.create_index.assert_awaited_once_with(
                    [("baseGroupId", 1), ("ruleKey", 1)], name="notification_rule_group_key", unique=True
                )
                count = {"create_index": 1, "index_information": 2, "migrated": 2}.get(step, 3)
                self.assertEqual([c[0] for c in rules.method_calls], ["create_index", "index_information", "drop_index"][:count])
                if count == 3:
                    rules.drop_index.assert_awaited_once_with(previous)
