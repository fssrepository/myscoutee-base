import json
import unittest
from unittest.mock import AsyncMock, MagicMock
from redis.exceptions import RedisError
from pymongo.errors import DuplicateKeyError, OperationFailure
from starlette.exceptions import HTTPException
from base.domain.chat.messages import activity_recipients, mark, message_change, message_delivery, publish, write

from base.domain.chat.socket import frame, receive


class ChatStreamTests(unittest.IsolatedAsyncioTestCase):
    def test_edit_preserves_original_spacing_and_does_not_mutate_history_before_storage(self):
        msg = dict(senderAvatar={"id": "a"}, previousText=[{"text": "first"}], text=" old ", editedAtIso="at")

        def change(action):
            return message_change(msg, action, {"text": " new "}, [], {"id": "a"}, "Alex", "now")

        self.assertEqual(change("edit")["previousText"], [{"text": "first"}, dict(text=" old ", editedAtIso="at")])
        self.assertEqual(msg["previousText"], [{"text": "first"}])
        del msg["text"]
        self.assertEqual(change("edit")["previousText"][1]["text"], "")
        with self.assertRaises(HTTPException) as rejected:
            change("send")
        self.assertEqual(rejected.exception.status_code, 404)

    def test_only_the_selected_view_is_visible(self):
        hidden = dict(senderHidden=True, text="masked", mine=False)
        shared = dict(senderId="s", senderName="Alex", text="shared")
        event = dict(type="message", chatId="room", **shared)
        self.assertTrue(frame(event, "s")["message"]["mine"])
        event.update(viewerMessages=dict(a=hidden), recipientIds=dict(a=True, b=True, s=True, c=False))
        self.assertEqual(frame(event, "a")["message"], hidden)
        self.assertEqual(frame(event, "b")["message"], dict(shared, mine=False))
        self.assertEqual(frame(event, "s")["message"], dict(shared, mine=True))
        self.assertIsNone(frame(event, "c"))
        self.assertIsNone(frame(event, "other"))

    def test_receipts_and_typing_are_restricted(self):
        event = dict(type="read", chatId="room", senderId="s", senderInitials="S", senderGender="man",
                     senderImageUrl="img", messageIds=["m"], readAtIso="now", unread=1, recipientIds=dict(b=True))
        self.assertIsNone(frame(event, "a"))
        self.assertEqual(frame(event, "b")["read"]["messageIds"], ["m"])
        event.update(type="typing", typing=True, senderName="Alex")
        self.assertTrue(frame(event, "b")["typing"]["typing"])

    async def test_delivery_isolates_both_directions_of_a_block(self):
        db = MagicMock()
        users = [
            dict(userId="s", blockedUserIds=["c", "outside"]), dict(userId="a", blockedUserIds=["s"]),
            dict(userId="b"), dict(userId="c"), dict(userId="other", blockedUserIds=["b"]),
        ]
        db.users.find.return_value.__aiter__.return_value = users
        copies = [dict(ownerUserId=uid, channelType="contact", memberIds=["other"]) for uid in "abc"]
        message = dict(chatId="room", id="m", sender="Alex", senderAvatar=dict(id="s"), text="shared", clientId="private")
        view, event = await message_delivery(db, message, users[1], copies)
        db.users.find.assert_called_once()
        self.assertCountEqual(db.users.find.call_args.args[0]["userId"]["$in"], ["s", "a", "b", "c", "other"])
        self.assertEqual(event["recipientIds"], dict(a=True, b=True, c=True))
        self.assertNotIn("mine", event)
        self.assertCountEqual(event["viewerMessages"], ["a", "c"])
        self.assertTrue(view["senderHidden"])
        self.assertEqual(view["clientId"], "")
        for uid in "ac":
            self.assertEqual(frame(event, uid)["message"], view)
        self.assertEqual(frame(event, "b")["message"]["senderName"], "Alex")
        self.assertIsNone(frame(event, "other"))
        _, event = await message_delivery(db, message, users[2], [])
        self.assertNotIn("viewerMessages", event)
        self.assertNotIn("recipientIds", event)

    async def test_activity_excludes_both_block_directions_and_fails_closed(self):
        db = MagicMock()
        rooms = [dict(ownerUserId=uid, channelType="contact") for uid in "sabc"]
        db.users.find.return_value.__aiter__.return_value = [
            dict(userId="s", blockedUserIds=["a"]), dict(userId="b", blockedUserIds=["s"]),
        ]
        self.assertEqual(await activity_recipients(db, [], "s"), {})
        self.assertEqual(await activity_recipients(db, rooms[:2], "s"), dict(s=True, a=True))
        db.users.find.assert_not_called()
        self.assertEqual(await activity_recipients(db, rooms, "s"), dict(s=True, c=True))
        condition = db.users.find.call_args.args[0]["$or"][1]
        self.assertEqual(condition["blockedUserIds"], "s")
        self.assertCountEqual(condition["userId"]["$in"], "sabc")
        rooms[0]["contactGroup"] = True
        self.assertEqual(await activity_recipients(db, rooms[:2], "s"), dict(s=True))
        rooms[0]["channelType"] = "event"
        db.users.find.side_effect = OperationFailure("read")
        self.assertEqual(await activity_recipients(db, rooms, "s"), {})

    async def test_publish_checks_current_activity_before_writing_the_stream(self):
        import json
        req = MagicMock(headers={}, query_params={"sessionKind": "demo"})
        req.app.state.redis.xadd = AsyncMock()
        users = req.app.state.demo.users
        users.find.return_value.__aiter__.return_value = [dict(userId="a", blockedUserIds=["s"])]
        rooms = [dict(ownerUserId=uid) for uid in "as"]
        event = dict(chatId="room", type="typing", senderId="s")
        await publish(req, dict(event), rooms)
        write = req.app.state.redis.xadd
        write.assert_awaited_once()
        key, fields = write.await_args.args
        self.assertEqual(key, "activities:chat:messages")
        self.assertEqual(fields["demo"], "true")
        self.assertEqual(json.loads(fields["payload"]), dict(event, recipientIds=dict(s=True)))
        users.find.side_effect = OperationFailure("read")
        await publish(req, dict(event), rooms)
        write.assert_awaited_once()
        await publish(req, dict(type="message"))
        self.assertEqual(write.await_count, 2)

    async def test_send_changes_refresh_preview_and_indexes_without_debiting_twice(self):
        import json
        from copy import deepcopy
        viewer = dict(userId="v", name="Viewer Alex", gender="Female")
        room = dict(_id="mine", id="room", ownerUserId="v", channelType="contact", unread=2)
        req = MagicMock(headers={}, query_params={})
        req.app.state.redis.xadd = AsyncMock()
        database = req.app.state.real
        database.chats.find.return_value.to_list = AsyncMock(return_value=[room])
        database.users.find.return_value.__aiter__.return_value = [viewer, dict(userId="p")]
        policies = database.accessPolicyDefinitions.aggregate = AsyncMock()
        policies.return_value.to_list.return_value = [dict(permission="chat.message", resourceType="chat", grants=[])]
        stored = {}
        rows = database.chatMessages
        latest = True

        def update(match, change):
            self.assertEqual(match["_id"], stored["_id"])
            stored.update(deepcopy(change["$set"]))
            return MagicMock(matched_count=1)

        rows.insert_one = AsyncMock(side_effect=lambda msg: stored.update(deepcopy(msg)))
        def find_message(match, *args, **kw):
            if match.get("id") == "source":
                self.assertEqual(match, dict(chatId="room", id="source"))
                self.assertEqual(stored["replyTo"], dict(id="source", sender="", text=""))
                return dict(sender="Peer", senderAvatar=dict(id="p"), text="full")
            return deepcopy(stored) if "id" in match or latest else None

        rows.find_one = AsyncMock(side_effect=find_message)
        rows.update_one = AsyncMock(side_effect=update)
        rows.update_many = AsyncMock()
        database.chats.update_many = AsyncMock()
        summaries = database.chats.bulk_write = AsyncMock()
        counters = database.users.bulk_write = AsyncMock()

        async def apply(action, **data):
            return await write(req, viewer, "room", data, action, stored.get("id", ""), " client ")

        for invalid in ("bad", [None, dict(type="image", entityId="file")]):
            with self.assertRaises(HTTPException) as error:
                await apply("send", attachments=invalid)
            self.assertEqual(error.exception.status_code, 400)
        rows.insert_one.assert_not_called()
        req.app.state.redis.xadd.side_effect = RedisError("stream offline")
        with self.assertLogs("base.domain.chat.messages", level="WARNING"):
            reply = dict(id=" source ", text=" excerpt ", sender="forged")
            sent = await apply("send", replyTo=reply, attachments=[
                dict(type=" IMAGE ", entityId=" file ", title=" Photo ", sizeBytes=-5, lifecycleRevision=9),
                dict(type="image", entityId="file", id=" thumb ", previewUrl=" link ", status=" unavailable "),
                dict(type="voice"), dict(title="missing"), None,
            ])
        self.assertEqual(sent["replyTo"], dict(id="source", text="excerpt", sender="Peer"))
        self.assertEqual(stored["replyTo"]["senderId"], "p")
        hour = int(stored["sentAtIso"][11:13])
        self.assertEqual(stored["time"], f"{hour % 12 or 12}:{stored['sentAtIso'][14:16]} {'AM' if hour < 12 else 'PM'}")
        image, thumb = stored["attachments"]
        self.assertRegex(image["id"], "^[0-9a-f-]{36}$")
        self.assertEqual((image["title"], image["status"], image["sizeBytes"]), ("Photo", "available", 0))
        self.assertNotIn("lifecycleRevision", image)
        self.assertEqual((thumb["id"], thumb["status"], thumb["previewUrl"]), ("thumb", "unavailable", "link"))
        req.app.state.redis.xadd.side_effect = None
        self.assertEqual((sent["senderInitials"], sent["senderGender"], stored["clientId"]), ("VA", "woman", "client"))
        self.assertEqual(stored["messageAttachmentKeys"], ["image:file"])
        self.assertEqual(stored["messageReactionUserIds"], [])
        self.assertEqual(summaries.await_args.args[0][0]._doc["$set"]["unread"], 0)
        self.assertEqual(counters.await_args.args[0][0]._doc["$inc"]["activities.chat.contacts"], -2)
        self.assertEqual((await apply("edit", text=" first "))["text"], "first")
        self.assertEqual(stored["previousText"], [dict(text="", editedAtIso="")])
        edited = stored["editedAtIso"]
        await apply("edit", text="second")
        self.assertEqual(stored["previousText"][1], dict(text="first", editedAtIso=edited))
        for pinned in [True, False]:
            await apply("pin", pinned=pinned)
            self.assertEqual(stored["pinnedByUserId"], "v" if pinned else "")
            self.assertEqual(bool(stored["pinnedAtIso"]), pinned)
        stored["reactions"] = [dict(userId=" p ", emoji="p"), dict(userId="v", emoji="old")]
        await apply("reaction", emoji=" yes ")
        self.assertEqual(stored["messageReactionUserIds"], ["p", "v"])
        reaction = stored["reactions"][1]
        self.assertEqual((reaction["userInitials"], reaction["userGender"], reaction["emoji"]), ("VA", "woman", "yes"))
        await apply("reaction", emoji="")
        self.assertEqual(stored["messageReactionUserIds"], ["p"])
        stored.pop("attachments")
        await apply("attachments", attachments=[dict(type="event", entityId="e", url=" event "), dict(type="link", url="local")])
        self.assertEqual(stored["messageAttachmentKeys"], ["event:e"])
        def poll(*ids):
            options = [dict(id="yes", votes=[dict(userId=uid) for uid in ids])]
            return dict(type="poll", id="vote", title="Choose", description=json.dumps(dict(options=options)))

        stored["attachments"] = [poll("p", 1), None]
        voted = await apply("attachments", attachments=[poll("v")])
        self.assertEqual(stored["pollVoterUserIds"], ["p", "1", "v"])
        self.assertEqual(len(voted["attachments"]), 1)
        votes = json.loads(voted["attachments"][0]["description"])["options"][0]["votes"]
        self.assertEqual(votes[1], {"userId": 1})
        self.assertEqual(votes[2]["name"], "Viewer Alex")
        self.assertEqual(summaries.await_count, 9)
        for call in summaries.await_args_list[1:]:
            change = call.args[0][0]
            self.assertEqual(change._doc["$inc"], dict(revision=1))
            self.assertNotIn("unread", change._doc["$set"])
            self.assertEqual(change._filter, dict(_id="mine", archivedAtIso=None))
        latest = False
        await apply("delete")
        self.assertEqual(summaries.await_count, 9)
        counters.assert_awaited_once()
        rows.update_many.assert_awaited_once()
        database.chats.update_many.assert_awaited_once()
        for field in ("messageAttachmentKeys", "pollVoterUserIds", "messageReactionUserIds", "previousText"):
            self.assertEqual(stored[field], [])
        self.assertEqual(req.app.state.redis.xadd.await_count, 10)
        event = json.loads(req.app.state.redis.xadd.await_args.args[1]["payload"])
        self.assertEqual(event["text"], "")
        self.assertNotIn("messageAttachmentKeys", event)

    async def test_activity_normalizes_typing_and_receipts_in_an_accessible_room(self):
        req = MagicMock(headers={}, query_params={})
        req.app.state.redis.xadd = AsyncMock()
        database = req.app.state.real
        rooms = database.chats.find.return_value.to_list = AsyncMock(
            return_value=[dict(ownerUserId="viewer", id="room", channelType="contact")])
        user = dict(userId="viewer", gender=" Female ")
        await receive(req, user, "room", dict(type=" TYPING ", typing=True))
        event = json.loads(req.app.state.redis.xadd.await_args.args[1]["payload"])
        self.assertEqual(event, dict(type="typing", chatId="room", senderId="viewer", senderName="viewer",
                                    senderInitials="VI", senderGender="woman", typing=True, recipientIds=dict(viewer=True)))
        await receive(req, dict(user, name=" Ada Smith "), "room", dict(type="typing"))
        event = json.loads(req.app.state.redis.xadd.await_args.args[1]["payload"])
        self.assertEqual((event["senderInitials"], event["typing"]), ("AS", False))
        database.chatMessages.find.return_value.to_list = AsyncMock(return_value=[])
        for ids in ([], [" ", None], "invalid", [" m ", "m", "", "0"]):
            await receive(req, user, "room", dict(type="read", messageIds=ids))
        database.chatMessages.find.assert_called_once_with({"chatId": "room", "id": {"$in": ["m", "0"]}})
        rooms.return_value = []
        with self.assertRaises(HTTPException) as error:
            await receive(req, user, "room", dict(type="typing"))
        self.assertEqual(error.exception.status_code, 404)
        self.assertEqual(req.app.state.redis.xadd.await_count, 2)

    async def test_stable_retries_never_publish_or_increment_again(self):
        viewer = dict(userId="v")
        req = MagicMock(headers={}, query_params={})
        database = req.app.state.real
        database.chats.find.return_value.to_list = AsyncMock(return_value=[dict(_id="mine", id="room", ownerUserId="v")])
        database.users.find.return_value.__aiter__.return_value = [viewer]
        policies = database.accessPolicyDefinitions.aggregate = AsyncMock()
        policies.return_value.to_list.return_value = [dict(permission="chat.message", resourceType="chat", grants=[])]
        rows = database.chatMessages
        rows.insert_one = AsyncMock(side_effect=DuplicateKeyError("duplicate"))

        def previous(query):
            inserted = rows.insert_one.await_args.args[0]
            self.assertEqual(query, {"_id": inserted["_id"], "senderAvatar.id": "v"})
            return dict(inserted, text="original")

        rows.find_one = AsyncMock(side_effect=previous)
        async def retry(client):
            return await write(req, viewer, "room", dict(text="retry"), client=client)
        for data in ({}, dict(type="message", text=" "), dict(type="unknown")):
            self.assertIsNone(await receive(req, viewer, "room", data))
        ack = await receive(req, viewer, "room", dict(type=" MESSAGE ", text="retry", clientId=" client "))
        original = ack["message"]
        self.assertEqual(ack, dict(type="ack", chatId="room", message=original, messageId=original["id"],
                                   clientId="client", read=None, typing=None, error=None))
        self.assertEqual((original["text"], original["senderName"], original["mine"]), ("original", "v", True))
        self.assertEqual(rows.insert_one.await_args.args[0]["clientId"], "client")
        rows.find_one.side_effect = [None, OperationFailure("read")]
        for client in ["client", "client", " ", "client"]:
            if rows.insert_one.await_count == 4:
                rows.insert_one.side_effect = OperationFailure("write")
            with self.assertRaises(HTTPException) as error:
                await retry(client)
            self.assertEqual(error.exception.status_code, 503)
            self.assertEqual(rows.insert_one.await_args.args[0]["id"] == original["id"], bool(client.strip()))
        self.assertEqual(rows.find_one.await_count, 3)
        database.chats.bulk_write.assert_not_called()
        req.app.state.redis.xadd.assert_not_called()

    async def test_mark_only_counts_modified_messages_and_uses_account_inbox(self):
        import json
        req = MagicMock(headers={}, query_params={})
        req.app.state.redis.xadd = AsyncMock()
        db = req.app.state.real
        user = dict(userId="v", accountUserId="parent", name="Viewer Alex", gender="Female", images=[" photo "])
        chat = dict(id="room", ownerUserId="v", channelType="contact", unread=10)
        before = dict(chat, unread=3, channelType="supportCase")
        db.chatMessages.update_one = AsyncMock(side_effect=lambda q, u: MagicMock(modified_count=int(q["id"] != "race")))
        db.chatMessages.update_many = AsyncMock(return_value=MagicMock(modified_count=0))
        db.userNotifications.update_many = AsyncMock(return_value=MagicMock(modified_count=1))
        db.users.update_one = AsyncMock()
        db.chats.find_one_and_update = AsyncMock(return_value=before)
        rows = [
            dict(id=""), dict(id="own", senderAvatar=dict(id=" v ")), dict(id="gone", deletedAtIso="now"),
            dict(id="already", readBy=[dict(id=" v ")]), dict(id="indexed", messageReadByUserIds=["v"]),
            dict(id="race"), dict(id="first"), dict(id="second", readBy=[], messageReadByUserIds=[]),
        ]
        receipt = await mark(req, user, chat, rows, False)
        self.assertEqual(receipt["messageIds"], ["first", "second"])
        self.assertEqual(receipt["unread"], 1)
        self.assertEqual(receipt["userImageUrl"], "photo")
        self.assertEqual(rows[6]["readBy"], [dict(id="v", initials="VA", gender="woman")])
        self.assertEqual(rows[7]["messageReadByUserIds"], ["v"])
        self.assertNotIn("readBy", rows[5])
        self.assertEqual([call.args[0]["id"] for call in db.chatMessages.update_one.await_args_list], ["race", "first", "second"])
        alerts = db.userNotifications.update_many
        self.assertEqual(alerts.await_args.args[0]["payload.messageId"]["$in"], receipt["messageIds"])
        self.assertEqual(alerts.await_args.args[0]["recipientUserId"], "parent")
        counters = db.users.update_one.await_args_list
        self.assertEqual(counters[0].args, (dict(userId="parent"), {"$inc": {"activities.notifications": -1}}))
        self.assertEqual(counters[1].args[1]["$inc"]["activities.chat.appSupport"], -2)
        stored = db.chats.find_one_and_update
        self.assertEqual(stored.await_args.args[1][0]["$set"]["unread"]["$max"][1]["$subtract"], ["$unread", 2])
        send = req.app.state.redis.xadd
        self.assertEqual(json.loads(send.await_args.args[1]["payload"])["messageIds"], receipt["messageIds"])
        self.assertIsNone(await mark(req, user, chat, rows, False, "race"))
        send.assert_awaited_once()
        alerts.assert_awaited_once()

        alerts.return_value.modified_count = 0
        stored.return_value = None
        self.assertIsNone(await mark(req, user, dict(chat, unread=0), [], True))
        self.assertIsNone(await mark(req, user, dict(chat, unread=0), [dict(id="race")], True))
        self.assertEqual((await mark(req, user, chat, [], True))["unread"], 0)
        send.assert_awaited_once()
        stored.return_value = chat
        db.chatMessages.update_many.return_value.modified_count = 2
        self.assertEqual((await mark(req, user, chat, [dict(id="m")], True))["unread"], 0)
        self.assertNotIn("id", db.chatMessages.update_many.await_args.args[0])
        self.assertNotIn("payload.messageId", alerts.await_args.args[0])
        self.assertEqual(counters[-1].args[1]["$inc"]["activities.chat.contacts"], -10)
        self.assertEqual(stored.await_args.args[1][0]["$set"]["unread"], 0)
        await mark(req, dict(userId="v"), dict(chat, ownerUserId="other"), [dict(id="m")], False)
        self.assertEqual(stored.await_count, 3)


    async def test_send_checks_direct_access_and_repairs_missing_owner_before_insert(self):
        import json
        from base.domain.chat.access import owner_key

        viewer = dict(userId="v")
        room = dict(_id="mine", id="room", ownerUserId="v", channelType="contact", memberIds=["v", "p"])
        for failure, status in [("permission", 503), ("denied", 403), ("count", 503), ("copy", 503), ("", 200)]:
            req = MagicMock(headers={}, query_params={})
            req.app.state.redis.time = AsyncMock(return_value=(1000, 0))
            req.app.state.redis.pipeline.return_value.execute = AsyncMock(return_value=(0, [b"p:" + b"a" * 36]))
            req.app.state.redis.xadd = AsyncMock()
            database = req.app.state.real
            database.chats.find.return_value.to_list = AsyncMock(return_value=[room])
            database.users.find.return_value.__aiter__.return_value = [viewer, dict(userId="p")]
            policies = database.accessPolicyDefinitions.aggregate = AsyncMock()
            policies.return_value.to_list.return_value = [dict(permission="chat.message.create", resourceType="chat", grants=[])]
            permission = database.chatAccess.find_one = AsyncMock(return_value=None if failure == "denied" else dict(status="approved"))
            count = database.chatMessages.count_documents = AsyncMock(return_value=3)
            repair = database.chats.update_one = AsyncMock()
            insert = database.chatMessages.insert_one = AsyncMock()
            database.chats.bulk_write = AsyncMock()
            database.users.bulk_write = AsyncMock()
            if failure and failure != "denied":
                {"permission": permission, "count": count, "copy": repair}[failure].side_effect = OperationFailure(failure)
            send = write(req, viewer, "room", dict(text="hello"))
            if failure:
                with self.assertRaises(HTTPException) as error:
                    await send
                self.assertEqual(error.exception.status_code, status)
                insert.assert_not_called()
                self.assertEqual(repair.await_count, int(failure == "copy"))
                req.app.state.redis.xadd.assert_not_called()
                continue
            self.assertEqual((await send)["text"], "hello")
            insert.assert_awaited_once()
            permission.assert_awaited_once_with({"_id": "1:pv", "status": "approved"}, {"version": 1})
            count.assert_awaited_once_with({"chatId": "room", "senderAvatar.id": {"$ne": "p"}, "readBy.id": {"$ne": "p"}})
            key = owner_key("p", "room")
            repaired = {**room, **key, "ownerUserId": "p", "unread": 3}
            repair.assert_awaited_once_with(key, {"$setOnInsert": repaired}, upsert=True)
            self.assertEqual(database.chats.bulk_write.await_args.args[0][1]._doc["$inc"]["unread"], 1)
            self.assertEqual(database.users.bulk_write.await_args.args[0][0]._doc["$inc"]["activities.chat.contacts"], 1)
            event = json.loads(req.app.state.redis.xadd.await_args.args[1]["payload"])
            self.assertEqual(event["recipientIds"], {"p": True, "v": True})

            database.chats.find.return_value.to_list.return_value = [room, dict(repaired, unread=2**31 - 1)]
            await write(req, viewer, "room", dict(text="limit"))
            repair.assert_awaited_once()
            self.assertEqual(database.chats.bulk_write.await_args.args[0][1]._doc["$inc"], {"revision": 1})
            database.users.bulk_write.assert_awaited_once()
