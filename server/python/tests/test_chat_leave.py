import unittest
from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock

from pymongo.errors import DuplicateKeyError, OperationFailure
from starlette.exceptions import HTTPException
from base.domain.chat.access import leave


class ChatLeaveTests(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        self.db = MagicMock()
        self.actor = {"userId": "profile", "accountUserId": " me "}
        self.room = dict(_id="mine", id="room", ownerUserId="me", memberIds=["me", "peer"], channelType="contact")
        self.owner = {"activities": {"chats": 3, "chat": {"contacts": 2}}}
        self.approved = dict(_id="current", groupChatId="room", status="approved", version=1)
        self.session = self.db.client.start_session.return_value.__aenter__.return_value

        async def run(write):
            return await write(self.session)

        self.session.with_transaction = AsyncMock(side_effect=run)
        self.db.chats.find_one = AsyncMock(return_value=self.room)
        self.db.chats.update_many = AsyncMock()
        self.db.chats.find_one_and_update = AsyncMock(return_value={"unread": 2})
        self.db.users.find_one = AsyncMock(return_value=self.owner)
        self.db.users.update_one = AsyncMock()
        self.db.users.find_one_and_update = AsyncMock(return_value={"contactRequestsPending": 0})
        self.db.chatAccess.find.return_value.__aiter__.return_value = [self.approved]
        self.db.chatAccess.update_one = AsyncMock(return_value=SimpleNamespace(matched_count=1))

    async def reject(self, status):
        with self.assertRaises(HTTPException) as error:
            await leave(self.db, self.actor, "room")
        self.assertEqual(error.exception.status_code, status)

    async def test_only_related_permissions_and_authenticated_account_are_changed(self):
        self.room.update(contactGroup=True, pendingMemberIds=["other"])
        self.db.chatAccess.find.return_value.__aiter__.return_value = [
            dict(_id="direct", leftUserId="me", rightUserId="peer", status="approved"),
            dict(self.approved, _id="incoming", status="pending", requestedBy="other"), self.approved,
        ]
        result = await leave(self.db, self.actor, "room")
        self.assertEqual(result["chats"], 3)
        self.assertEqual(result["chatCounters"]["contacts"], 2)
        self.db.chats.find_one.assert_awaited_once_with(dict(id="room", ownerUserId="me", channelType="contact"), session=self.session)
        keys = self.db.chatAccess.find.call_args.args[0]["_id"]["$in"]
        self.assertCountEqual(keys, ["2:mepeer", "room:2:mepeer", "2:meother", "room:2:meother"])
        self.db.chatAccess.update_one.assert_awaited_once()
        key, update = self.db.chatAccess.update_one.await_args.args
        self.assertEqual(key, dict(_id="current", status="approved", version=1))
        self.assertEqual(update["$set"]["status"], "archived")
        self.assertEqual(update["$set"]["version"], 2)
        self.db.chats.update_many.assert_awaited_once_with(
            dict(id="room", ownerUserId={"$ne": "me"}, memberIds="me", archivedAtIso=None),
            {"$pull": {"memberIds": "me"}, "$inc": {"revision": 1}}, session=self.session,
        )
        fields = self.db.chats.find_one_and_update.await_args.args[1]["$set"]
        self.assertEqual(fields, {"unread": 0, "archivedAtIso": update["$set"]["decidedAtIso"]})
        self.db.users.update_one.assert_awaited_once_with({"userId": "me"}, {"$inc": {
            "activities.chats": -2, "activities.chat.all": -2, "activities.chat.contacts": -2,
        }}, session=self.session)

    async def test_archive_links_only_matching_legacy_previews_at_departure(self):
        self.room.update(memberIds=["me"], lastMessage="Sent an image")
        item = dict(id="m", sentAtIso="then", attachments=[dict(type="image")])
        find = self.db.chatMessages.find_one = AsyncMock()
        for latest, expected in [(item, "m"), (None, None), (dict(item, text="other"), None)]:
            find.return_value = latest
            await leave(self.db, self.actor, "room")
            fields = self.db.chats.find_one_and_update.await_args.args[1]["$set"]
            self.assertEqual(fields.get("lastMessageId"), expected)
            find.assert_awaited_with(
                {"chatId": "room", "sentAtIso": {"$lte": fields["archivedAtIso"]}},
                sort=[("sentAtIso", -1), ("id", -1)], session=self.session,
            )
        find.reset_mock()
        find.side_effect = OperationFailure("preview")
        await self.reject(503)
        self.room.update(lastMessageId="known")
        await leave(self.db, self.actor, "room")
        self.assertEqual(find.await_count, 1)

    async def test_retry_and_last_member_departure(self):
        self.room.update(archivedAtIso="2026-03-09")
        self.assertEqual((await leave(self.db, {"userId": "me"}, "room"))["chats"], 3)
        self.db.chats.update_many.assert_not_awaited()
        self.db.chats.find_one_and_update.assert_not_awaited()
        self.room.update(archivedAtIso=None, memberIds=["me"])
        self.db.chats.find_one_and_update.return_value = None
        await leave(self.db, self.actor, "room")
        self.db.chats.update_many.assert_awaited_once()
        self.db.chatAccess.find.assert_not_called()
        self.db.users.update_one.assert_not_awaited()

    async def test_missing_version_and_outgoing_group_request(self):
        self.approved.update(requestedBy="me", leftUserId="peer", rightUserId="me", status="pending", version=None)
        await leave(self.db, self.actor, "room")
        self.assertEqual(self.db.chatAccess.update_one.await_args.args[1]["$set"]["version"], 0)
        self.assertEqual(self.db.chats.update_many.await_args_list[0].args[1], {"$pull": {"pendingMemberIds": "peer"}})
        self.assertEqual(self.db.users.find_one_and_update.await_args.args[0], {"userId": "peer"})

    async def test_missing_actors_and_conflicts(self):
        for self.actor in ({}, {"userId": "anonymousUser"}):
            await self.reject(401)
        self.db.client.start_session.assert_not_called()
        self.actor = {"userId": "me"}
        for row in (None, {"memberIds": ["other"]}):
            self.db.chats.find_one.return_value = row
            await self.reject(404)
        self.db.chats.find_one.return_value = self.room
        self.db.chatAccess.update_one.return_value.matched_count = 0
        await self.reject(409)
        self.db.chatAccess.update_one.side_effect = DuplicateKeyError("duplicate")
        await self.reject(409)
        self.approved["version"] = 2**63 - 1
        await self.reject(409)
        self.db.users.find_one.assert_not_awaited()

    async def test_storage_errors_do_not_return_stale_counters(self):
        for operation in (self.db.chats.find_one, self.db.chatAccess.find, self.db.chatAccess.update_one,
                          self.db.chats.update_many, self.db.chats.find_one_and_update, self.db.users.update_one):
            operation.side_effect = OperationFailure("storage")
            await self.reject(503)
            operation.side_effect = None
        self.db.users.find_one.assert_not_awaited()
        self.db.users.find_one.return_value = None
        await self.reject(503)
        self.db.users.find_one.side_effect = OperationFailure("counters")
        await self.reject(503)
