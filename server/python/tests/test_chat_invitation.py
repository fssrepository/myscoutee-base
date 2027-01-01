import unittest
from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock, patch

from pymongo.errors import OperationFailure
from starlette.exceptions import HTTPException
from base.domain.chat.access import apply_invitation, change_access, increments, retire


class ChatInvitationTests(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        self.db = MagicMock()
        self.req = SimpleNamespace(app=SimpleNamespace(state=SimpleNamespace(real=self.db)), headers={}, query_params={})
        self.session = self.db.client.start_session.return_value.__aenter__.return_value
        self.users = {"a": dict(userId="a", name="Alice"), "b": dict(userId="b", name="Bob")}
        self.pending = dict(status="pending", requestedBy="a", requestedAtIso="2026-01-03T08:00:00Z",
                            leftUserId="a", rightUserId="b", version=1)
        self.approved = dict(self.pending, status="approved", decidedAtIso="later", version=2)
        self.room = dict(memberIds=["a", "b"], lastMessage="Third", lastSubjectUserId="c", lastSenderId="a", dateIso="now")
        self.rooms = self.db.chats
        self.rooms.update_one = AsyncMock(return_value=SimpleNamespace(matched_count=1))
        self.rooms.update_many = AsyncMock()
        self.rooms.find_one_and_update = AsyncMock(return_value=self.room)
        self.db.chatMessages.update_one = AsyncMock()
        self.db.users.find.return_value.__aiter__.return_value = list(self.users.values())

    async def apply(self, row):
        await apply_invitation(self.db, self.session, row, self.users)

    async def test_opening_message_and_approval_share_one_room(self):
        await self.apply(self.pending)
        self.db.chatMessages.update_one.assert_not_awaited()
        await self.apply(dict(self.pending, message="First"))
        insert = self.rooms.update_one.await_args.args[1]
        fields = insert["$setOnInsert"]
        self.assertEqual(fields["id"], "c-contact-YQpi.2")
        self.assertEqual(fields["ownerUserId"], "a")
        self.assertEqual(fields["memberIds"], ["a"])
        self.assertEqual(fields["title"], "Bob")
        self.assertEqual(insert["$addToSet"], {"pendingMemberIds": "b"})
        key, update = self.db.chatMessages.update_one.await_args.args
        opening = update["$setOnInsert"]
        self.assertEqual(opening["id"], fields["lastMessageId"])
        self.assertEqual(opening["text"], "First")
        self.assertEqual(opening["senderAvatar"]["id"], "a")
        self.assertEqual(key["_id"], "chat-message:c-contact-YQpi.2:c-contact-YQpi.2-request")
        await self.apply(self.approved)
        copy = self.rooms.update_one.await_args.args[1]["$setOnInsert"]
        self.assertEqual(copy["id"], fields["id"])
        self.assertEqual(copy["title"], "Alice")
        self.assertEqual(copy["lastMessage"], "Third")
        self.assertEqual(copy["lastSubjectUserId"], "c")
        self.assertEqual(copy["dateIso"], "now")
        self.assertNotIn("createdBy", copy)
        await self.apply(dict(self.approved, status="rejected"))
        self.assertEqual(self.rooms.update_many.await_args.args[1], {"$pull": {"pendingMemberIds": "b"}})

    async def test_merge_and_restore_only_archived_rows(self):
        self.room.update(contactGroup=True, pendingMemberIds=["e"], createdBy="c", groupCreatedBy="c", groupCreatedAtIso="start")
        self.rooms.find.return_value.__aiter__.return_value = [dict(memberIds=["a", "c"]), dict(memberIds=[" d ", "", "c"]), {}]
        await self.apply(dict(self.approved, groupChatId="g"))
        ids = ["a", "b", "c", "d"]
        self.rooms.find.assert_called_once_with({"id": "g", "archivedAtIso": None}, {"memberIds": 1}, session=self.session)
        self.assertEqual(self.db.users.find.call_args.args[0]["userId"]["$in"], ids)
        insert, restore = self.rooms.update_one.await_args_list
        fields = insert.args[1]["$setOnInsert"]
        self.assertEqual(fields["memberIds"], ids)
        self.assertEqual(fields["pendingMemberIds"], ["e"])
        self.assertEqual(fields["groupCreatedAtIso"], "start")
        self.assertEqual(fields["invitedAtIso"], self.pending["requestedAtIso"])
        self.assertEqual(restore.args[0]["archivedAtIso"], {"$ne": None})
        self.assertNotIn("unread", restore.args[1]["$set"])
        self.assertIn("archivedAtIso", restore.args[1]["$unset"])
        sync, remove = self.rooms.update_many.await_args_list
        self.assertEqual(sync.args[0]["memberIds"], {"$not": {"$all": ids}})
        self.assertEqual(sync.args[1]["$addToSet"], {"memberIds": {"$each": ids}})
        self.assertEqual(remove.args[1], {"$pull": {"pendingMemberIds": "b"}})

    async def test_first_expansion_only_marks_non_group_copies(self):
        self.rooms.update_one.return_value.matched_count = 0
        self.rooms.find.return_value.__aiter__.return_value = []
        await self.apply(dict(self.approved, groupChatId="g"))
        creation = self.rooms.update_many.await_args_list[0]
        self.assertEqual(creation.args[0]["contactGroup"], {"$ne": True})
        self.assertEqual(creation.args[1]["$set"], dict(contactGroup=True, groupCreatedBy="a", groupCreatedAtIso="later"))
        self.rooms.update_one.assert_awaited_once()
        self.assertEqual(self.rooms.update_one.await_args.args[1]["$setOnInsert"]["pendingMemberIds"], [])

    async def test_conflicts_before_recipient_copy(self):
        self.rooms.find.return_value.__aiter__.return_value = [dict(memberIds=["c"])]
        self.db.users.find.return_value.__aiter__.return_value = [dict(userId="c", blockedUserIds=["b"])]
        for row in [dict(self.approved, groupChatId="g"), self.approved]:
            self.room["memberIds"] = ["a", "b"] if "groupChatId" in row else ["a", "b", "c"]
            with self.assertRaises(HTTPException) as error:
                await self.apply(row)
            self.assertEqual(error.exception.status_code, 409)
        self.users["b"]["blockedUserIds"] = ["c"]
        self.db.users.find.return_value.__aiter__.return_value = [dict(userId="c")]
        with self.assertRaises(HTTPException) as error:
            await self.apply(dict(self.approved, groupChatId="g"))
        self.assertEqual(error.exception.status_code, 409)
        self.rooms.find_one_and_update.return_value = None
        with self.assertRaises(HTTPException) as error:
            await self.apply(self.approved)
        self.assertEqual(error.exception.status_code, 409)
        self.rooms.update_one.assert_not_awaited()

    @patch("base.domain.chat.access.notify_access", new_callable=AsyncMock)
    async def test_versioned_change_notifies_only_after_save(self, notify):
        async def run(write):
            return await write(self.session)

        self.session.with_transaction = AsyncMock(side_effect=run)
        self.db.chatAccess.find_one = AsyncMock(return_value=None)
        self.db.chatAccess.insert_one = AsyncMock()
        self.db.chatAccess.replace_one = AsyncMock(return_value=SimpleNamespace(matched_count=1))
        self.db.users.find_one_and_update = AsyncMock(return_value={"contactRequestsPending": 2})
        self.assertEqual(await change_access(self.req, "a", "b", {"action": "request"}), ("", None, None))
        self.assertEqual(self.db.chatAccess.insert_one.await_args.args[0]["version"], 0)
        self.db.chatAccess.find_one.return_value = self.pending
        approve = {"action": "approve", "version": 1}
        self.assertEqual(await change_access(self.req, "b", "a", approve), ("", 2, None))
        self.assertEqual(self.db.chatAccess.replace_one.await_args.args[1]["version"], 2)
        self.assertEqual(notify.await_count, 2)
        self.db.chatAccess.replace_one.return_value.matched_count = 0
        with self.assertRaises(HTTPException) as error:
            await change_access(self.req, "b", "a", approve)
        self.assertEqual(error.exception.status_code, 409)
        self.db.chatAccess.replace_one.side_effect = OperationFailure("write")
        with self.assertRaises(HTTPException) as error:
            await change_access(self.req, "b", "a", approve)
        self.assertEqual(error.exception.status_code, 503)
        self.assertEqual(notify.await_count, 2)

    @patch("base.domain.chat.access.notify_access", new_callable=AsyncMock)
    async def test_unavailable_users_versions_and_missing_counter(self, notify):
        async def run(write):
            return await write(self.session)

        self.session.with_transaction = AsyncMock(side_effect=run)
        self.db.chatAccess.find_one = AsyncMock()
        self.db.chatAccess.replace_one = AsyncMock(return_value=SimpleNamespace(matched_count=1))
        self.db.users.find_one_and_update = AsyncMock(return_value=None)
        for version in (True, 1.5, 2**63, -(2**63) - 1):
            with self.assertRaises(HTTPException) as error:
                await change_access(self.req, "b", "a", {"action": "approve", "version": version})
            self.assertEqual(error.exception.status_code, 400)
        self.session.with_transaction.assert_not_awaited()
        for version in (None, 2**63 - 1):
            self.db.chatAccess.find_one.return_value = dict(self.pending, version=version, status="archived")
            with self.assertRaises(HTTPException) as error:
                await change_access(self.req, "b", "a", {"action": "request"})
            self.assertEqual(error.exception.status_code, 409)
        self.db.chatAccess.replace_one.assert_not_awaited()
        notify.assert_not_awaited()
        self.db.chatAccess.find_one.return_value = self.pending
        with self.assertRaises(HTTPException) as error:
            await change_access(self.req, "b", "a", {"action": "reject", "version": 1})
        self.assertEqual(error.exception.status_code, 503)
        self.db.users.find.return_value.__aiter__.return_value = []
        with self.assertRaises(HTTPException) as error:
            await change_access(self.req, "b", "a", {"action": "request"})
        self.assertEqual(error.exception.status_code, 404)

    async def test_retire_direct_request_debits_recipient_without_group_update(self):
        self.db.chatAccess.update_one = AsyncMock(return_value=SimpleNamespace(matched_count=1))
        self.db.users.find_one_and_update = AsyncMock(return_value={"contactRequestsPending": 2})
        count = await retire(self.db, self.session, dict(self.pending, _id="p"), "b", "now")
        self.assertEqual(count, 2)
        self.assertEqual(self.db.users.find_one_and_update.await_args.args[0], {"userId": "b"})
        self.rooms.update_many.assert_not_awaited()

    def test_support_and_event_counters(self):
        totals = {"activities.chats": -2, "activities.chat.all": -2}
        for channel in ("appSupport", "supportCase"):
            self.assertEqual(increments({"channelType": channel}, -2), {**totals, "activities.chat.appSupport": -2})
        self.assertEqual(increments({"channelType": "event"}, -2), totals)

    async def test_old_room_without_preview_timestamp(self):
        del self.room["dateIso"]
        await self.apply(self.approved)
        copy = self.rooms.update_one.await_args.args[1]["$setOnInsert"]
        self.assertEqual(copy["dateIso"], "")
        self.assertEqual(copy["lastMessage"], "Third")
