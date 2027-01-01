import unittest
from unittest.mock import AsyncMock, MagicMock, patch

from base.domain.notifications import releases


class ReleaseNotificationTest(unittest.IsolatedAsyncioTestCase):
    @patch.object(releases, "emails", ["operator@example.org"])
    async def test_only_primary_operators_are_checked_for_prior_delivery(self):
        db = MagicMock()
        db.users.find.return_value.__aiter__.return_value = [
            {"userId": "child", "workspaceGroupId": "g"}, {}, {"userId": "owner", "workspaceGroupId": " "},
        ]
        db.notificationOutbox.find_one = AsyncMock(return_value={"_id": "existing"})
        await releases.notify(None, None, " ")
        await releases.notify(None, db, "v2")
        query, fields = db.users.find.call_args.args
        self.assertEqual(query, {"email": {"$in": ["operator@example.org"]}, "operator": True, "status": {"$ne": "D"}})
        self.assertEqual(fields["workspaceGroupId"], 1)
        db.notificationOutbox.find_one.assert_awaited_once_with({"_id": "role:release-available:v2:owner"}, {"_id": 1})
