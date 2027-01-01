import unittest
from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock, call

from pymongo.errors import OperationFailure
from starlette.exceptions import HTTPException
from base.domain.chat.access import change_access, personal_block


class ChatBlockTests(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        self.me = {"userId": "me", "accountUserId": " owner "}
        self.peer = {"userId": "peer", "accountUserId": " other "}
        self.people = {"me": self.me, "peer": self.peer}
        self.db = MagicMock()
        self.session = self.db.client.start_session.return_value.__aenter__.return_value
        self.db.chatAccess.find.return_value.__aiter__.return_value = []
        self.db.chatAccess.update_one = AsyncMock(return_value=SimpleNamespace(matched_count=1))
        self.db.chats.update_many = AsyncMock()
        self.db.chats.find_one_and_update = AsyncMock(return_value=None)
        self.db.users.update_one = AsyncMock()
        self.db.users.find_one_and_update = AsyncMock(return_value={"blockedUserIds": ["peer"]})
        self.db.userNotifications.update_many = AsyncMock(return_value=SimpleNamespace(matched_count=0))
        self.db.userNotifications.count_documents = AsyncMock(return_value=4)

    async def block(self, value=True):
        return await personal_block(self.db, self.session, self.people, "me", "peer", value)

    async def test_only_direct_copy_and_incoming_group_invite_are_retired(self):
        direct = dict(_id="direct", leftUserId="me", rightUserId="peer", status="approved", version=3)
        group = dict(direct, _id="existing", groupChatId="group")
        pending = dict(group, _id="invite", status="pending", requestedBy="peer")
        self.db.chatAccess.find.return_value.__aiter__.return_value = [group, direct, pending]
        self.db.chats.find.return_value.__aiter__.return_value = [dict(_id="mine", ownerUserId="me", channelType="contact")]
        self.db.users.find_one_and_update.side_effect = [{"contactRequestsPending": 2}, {"blockedUserIds": ["peer"]}]
        self.db.userNotifications.update_many.side_effect = [
            SimpleNamespace(matched_count=1, modified_count=0), SimpleNamespace(matched_count=0),
        ]
        self.assertEqual(await self.block(), (None, 2, ["peer"]))
        self.assertEqual(self.db.chatAccess.find.call_args.args[0]["eventId"], {"$exists": False})
        self.assertEqual(self.db.chats.find.call_args.args[0]["ownerUserId"], "me")
        direct_change, invite = self.db.chats.update_many.await_args_list
        self.assertEqual(direct_change.args[0]["ownerUserId"], "peer")
        self.assertEqual(direct_change.args[1]["$pull"], {"memberIds": "me"})
        self.assertEqual(direct_change.args[1]["$set"], {"title": "", "avatar": "", "lastSenderId": ""})
        self.assertEqual(invite.args[1], {"$pull": {"pendingMemberIds": "me"}})
        self.assertEqual(self.db.chats.find_one_and_update.await_args.args[0]["_id"], "mine")
        self.assertEqual([x.args[0]["_id"] for x in self.db.chatAccess.update_one.await_args_list], ["direct", "invite"])
        self.assertEqual(self.db.users.find_one_and_update.await_args.args[1], {"$addToSet": {"blockedUserIds": "peer"}})
        self.db.userNotifications.update_many.assert_has_awaits([
            call(dict(recipientUserId="owner", senderUserId="peer"), {"$set": {"hiddenByBlock": True}}, session=self.session),
            call(dict(recipientUserId="other", senderUserId="me"), {"$set": {"hiddenByBlock": True}}, session=self.session),
        ])
        self.db.userNotifications.count_documents.assert_awaited_once_with(
            dict(recipientUserId="owner", readAtIso=None, hiddenByBlock={"$ne": True}), session=self.session,
        )
        self.db.users.update_one.assert_awaited_once_with(
            {"userId": "owner"}, {"$set": {"activities.notifications": 4}}, session=self.session,
        )

    async def test_reverse_block_and_missing_peer(self):
        self.me["blockedUserIds"] = [" peer ", 5, "peer", "keep"]
        self.db.users.find_one_and_update.return_value = {"blockedUserIds": ["keep"]}
        await self.block()
        self.db.users.find_one_and_update.assert_not_awaited()
        self.peer["blockedUserIds"] = [" me "]
        self.assertEqual(await self.block(False), (None, None, ["keep"]))
        self.assertEqual(self.db.users.find_one_and_update.await_args.args[1],
                         {"$pull": {"blockedUserIds": {"$in": [" peer ", "peer"]}}})
        self.assertEqual(self.db.userNotifications.update_many.await_args.args[1], {"$set": {"hiddenByBlock": True}})
        del self.people["peer"]
        await self.block(False)
        self.assertEqual(self.db.userNotifications.update_many.await_args.args, (
            {"recipientUserId": "peer", "senderUserId": "me"}, {"$unset": {"hiddenByBlock": ""}},
        ))
        self.db.users.find_one_and_update.reset_mock()
        self.me.clear()
        self.me["userId"] = "me"
        await self.block(False)
        self.db.users.find_one_and_update.assert_not_awaited()

    async def test_missing_and_foreign_peers_and_failed_writes(self):
        for people in ({}, {"me": self.me}, {"me": self.me, "peer": dict(self.peer, workspaceGroupId="other")}):
            with self.assertRaises(HTTPException) as error:
                await personal_block(self.db, self.session, people, "me", "peer", True)
            self.assertEqual(error.exception.status_code, 404)
        self.db.chatAccess.find.assert_not_called()
        self.db.users.find_one_and_update.return_value = None
        with self.assertRaises(HTTPException) as error:
            await self.block()
        self.assertEqual(error.exception.status_code, 503)
        self.db.userNotifications.update_many.assert_not_awaited()

    async def test_notification_failure_aborts_change(self):
        req = SimpleNamespace(app=SimpleNamespace(state=SimpleNamespace(real=self.db)), headers={}, query_params={})
        self.db.users.find.return_value.__aiter__.return_value = [self.me, self.peer]
        self.db.userNotifications.update_many.side_effect = OperationFailure("notification")
        self.db.chatAccess.find_one = AsyncMock(return_value=None)

        async def run(write):
            return await write(self.session)

        self.session.with_transaction = AsyncMock(side_effect=run)
        for action, status in ((" block ", 400), ("block", 503)):
            with self.assertRaises(HTTPException) as error:
                await change_access(req, "me", "peer", {"action": action})
            self.assertEqual(error.exception.status_code, status)
        self.db.userNotifications.update_many.assert_awaited_once()
