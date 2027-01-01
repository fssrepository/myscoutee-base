import json
import unittest
from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock

from pymongo.errors import OperationFailure
from starlette.exceptions import HTTPException
from starlette.requests import Request

from base.domain.notifications.inbox import preferences


class NotificationInboxTests(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        self.owner = {"userId": "owner"}
        self.database = MagicMock()
        self.database.users.update_one = AsyncMock()

    def request(self, payload, method="PUT", query=b"userId=other"):
        body = payload if isinstance(payload, bytes) else json.dumps(payload).encode()
        app = SimpleNamespace(state=SimpleNamespace(real=self.database))
        return Request({
            "type": "http", "method": method, "path": "/notifications/preferences", "query_string": query,
            "headers": [], "state": {"delegated": self.owner}, "app": app,
        }, AsyncMock(return_value={"type": "http.request", "body": body}))

    async def rejected(self, status, response):
        with self.assertRaises(HTTPException) as error:
            await response
        self.assertEqual(error.exception.status_code, status)

    async def test_preferences_require_authenticated_owner_and_boolean(self):
        for body in [b"{", b'{"muted":true} {}', {}, {"muted": "false"}, {"muted": 1}, {"muted": None}]:
            await self.rejected(400, preferences(self.request(body)))
        self.owner["userId"] = " "
        await self.rejected(401, preferences(self.request({"muted": True})))
        self.database.users.update_one.assert_not_awaited()

    async def test_preferences_do_not_trust_requested_user_or_hide_failed_writes(self):
        for muted in [True, False]:
            response = await preferences(self.request({"userId": "other", "muted": muted}))
            self.assertEqual(json.loads(response.body), {"muted": muted})
            self.database.users.update_one.assert_awaited_with(
                {"userId": "owner"}, {"$set": {"notificationPreferences.muted": muted}}
            )
        self.database.users.update_one.side_effect = OperationFailure("offline")
        await self.rejected(503, preferences(self.request({"muted": True})))
