import json
from unittest import IsolatedAsyncioTestCase
from unittest.mock import AsyncMock, MagicMock

from pymongo.errors import PyMongoError
from starlette.exceptions import HTTPException

from base.domain.integrations.clients import api


class AdminOverviewTest(IsolatedAsyncioTestCase):
    admin = "/admin-client/v1/overview"
    role = "/integrations/v1/query/admin/overview"

    def setUp(self):
        self.req = MagicMock(query_params={})
        self.req.headers = {"authorization": "Bearer msc_fixture", "x-myscoutee-client-id": "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee"}
        self.req.client.host = "127.0.0.1"
        self.db = self.req.app.state.real
        self.db.integrationTokens.find_one_and_update = AsyncMock(return_value={"_id": "key", "ownerUserId": "owner"})
        self.user = {"userId": "owner", "hostTier": "Admin", "email": "Admin@example.test",
                     "activities": {"chat": {"all": 9}, "adminJobs": 3}}
        self.db.users.find_one = AsyncMock(side_effect=lambda query: self.user.copy() if self.user else None)
        self.db.chats.find_one = AsyncMock(return_value={"dateIso": "recent"})
        self.req.app.state.catalogs[self.db].settings = AsyncMock(return_value={
            "adminAccessEnabled": True, "adminEmails": ["admin@example.test"]
        })

    async def get(self, path, status=200):
        self.req.url.path = path
        if status != 200:
            with self.assertRaises(HTTPException) as error:
                await api(self.req)
            self.assertEqual(error.exception.status_code, status)
            return
        return json.loads((await api(self.req)).body)

    async def test_admin_token_and_integration_role(self):
        self.assertEqual(await self.get(self.admin), {"attention": {
            "unreadMessages": 9, "unreadVersion": "recent", "failedJobs": 3
        }})
        self.assertEqual(self.db.integrationTokens.find_one_and_update.call_args.args[0]["scope"], "admin-client")
        self.db.users.find_one.assert_awaited_once_with({"userId": "owner"})
        self.db.chats.find_one.assert_awaited_once_with(
            {"ownerUserId": "owner", "unread": {"$gt": 0}, "lastSenderId": {"$ne": "owner"}},
            {"dateIso": 1}, sort=[("dateIso", -1)]
        )
        self.user.update(integrationAccess={"clients": {"key": "READ"}}, activities={"chat": {"all": -2}, "adminJobs": True})
        self.db.chats.find_one.return_value = None
        empty = {"attention": {"unreadMessages": 0, "unreadVersion": "", "failedJobs": 0}}
        self.assertEqual(await self.get(self.role), empty)
        self.assertEqual(self.db.integrationTokens.find_one_and_update.call_args.args[0]["scope"], {"$in": [None, "", "integration"]})
        self.user.pop("activities")
        self.assertEqual(await self.get(self.admin), empty)
        self.db.chats.find_one.return_value = {"dateIso": 42}
        await self.get(self.role, 503)
        self.db.chats.find_one.side_effect = PyMongoError("offline")
        await self.get(self.admin, 503)

    async def test_denial_precedes_chat_reads(self):
        for auth in ("", "Bearer mca_fixture", "Bearer invalid"):
            self.req.headers["authorization"] = auth
            await self.get(self.admin, 401)
        self.req.headers["authorization"] = "Bearer msc_fixture"
        await self.get(self.role, 403)
        for access in (42, [], {"mcp": False}, {"clients": False}, {"clients": []},
                       {"clients": {"key": 1}}, {"clients": {"key": "blocked"}}):
            self.user["integrationAccess"] = access
            await self.get(self.admin, 403)
        self.user["integrationAccess"] = {"clients": {"key": "full"}}
        for change in ({"accountUserId": "parent"}, {"workspaceGroupId": "group"}, {"hostTier": "member", "admin": True}):
            before = self.user
            self.user = before | change
            await self.get(self.role, 403)
            self.user = before
        self.user["status"] = "B"
        await self.get(self.admin, 403)
        await self.get(self.role, 401)
        self.user = None
        await self.get(self.admin, 403)
        await self.get(self.role, 401)
        self.db.chats.find_one.assert_not_awaited()
