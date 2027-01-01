import json
import unittest

from unittest.mock import MagicMock

from pymongo.errors import OperationFailure
from base.domain.chat.messages import poll_view, prepare_polls
from base.domain.chat.polls import merge_votes, remove_votes, voters


def poll(yes, no):
    options = [None, dict(id="yes", votes=yes), dict(id="no", votes=no), dict(id="maybe")]
    return dict(id="vote", type="poll", title="Choose", description=json.dumps(dict(options=options), separators=(",", ":")))


class ChatPollTests(unittest.IsolatedAsyncioTestCase):
    async def test_votes_use_verified_profiles_and_mask_missing_voters(self):
        db = MagicMock()
        users = [
            dict(userId="a", name=" 🌍 Alex Smith ", gender=" Female ", images=[None, " photo "]),
            dict(userId="b", gender="system", initials="SYS"), dict(userId="c", name="Carol"),
            dict(userId="d", status="d"), dict(userId="e", profileStatus="DELETED"),
        ]
        db.users.find.return_value.__aiter__.return_value = users
        original = poll([dict(userId="a", name="Fake", imageUrl="fake"), dict(userId="b"), dict(userId="c")],
                        [dict(userId=uid, name="private") for uid in "def"])
        saved, = await prepare_polls(db, [original])
        db.users.find.assert_called_once()
        self.assertCountEqual(db.users.find.call_args.args[0]["userId"]["$in"], "abcdef")
        _, yes, no, _ = json.loads(saved["description"])["options"]
        self.assertEqual(yes["votes"], [
            dict(userId="a", name="🌍 Alex Smith", initials="🌍S", gender="woman", imageUrl="photo"),
            dict(userId="b", name="b", initials="SYS", gender="system", imageUrl=""),
            dict(userId="c", name="Carol", initials="CA", gender="man", imageUrl=""),
        ])
        people = {u["userId"]: u for u in users}
        shown = json.loads(poll_view(original, people, lambda uid: uid == "a")["description"])["options"]
        self.assertEqual(shown[1]["votes"], [dict(userId="b"), dict(userId="c")])
        self.assertEqual(shown[2]["votes"], no["votes"])
        self.assertEqual(no["votes"], [dict(userId=uid, name="Deleted user", initials="DU", gender="deleted", imageUrl="")
                                      for uid in "def"])
        db.users.find.side_effect = OperationFailure("read")
        self.assertEqual(await prepare_polls(db, [poll([], [])]), [poll([], [])])
        with self.assertRaises(OperationFailure):
            await prepare_polls(db, [original])

    def test_vote_preserves_hidden_members_and_other_attachments(self):
        a, b, c = dict(userId="a", name="Alex"), dict(userId="b"), dict(userId="c")
        image = dict(id="other", type="image")
        old = poll([a, c], [b])
        stored = [image, dict(old, id="second"), old]
        self.assertEqual(remove_votes(old, lambda uid: uid == "a"), poll([c], [b]))
        escaped = dict(old, description=old["description"].replace('"a"', r'"\u0061"'))
        self.assertEqual(remove_votes(escaped, lambda uid: uid == "a"), poll([c], [b]))
        submitted = dict(poll([b, dict(userId="forged")], []), title="Replaced")
        updated = merge_votes(stored, [image, submitted], "b")
        self.assertEqual(updated, [image, stored[1], poll([a, c, b], [])])
        self.assertEqual(voters([updated[2]]), ["a", "c", "b"])
        self.assertEqual(voters(updated), ["a", "c", "b"])
        self.assertEqual(merge_votes(updated, [poll([], [])], "b")[2], poll([a, c], []))
        self.assertEqual(stored[2], poll([a, c], [b]))
        for description in ("{}", "{", "null"):
            self.assertEqual(merge_votes(updated, [dict(submitted, description=description)], "b")[2], poll([a, c], []))
        self.assertEqual(merge_votes(stored, [image], "b"), [image])
        self.assertEqual(merge_votes([], [submitted], "b"), [submitted])

    def test_legacy_and_unchanged_poll_descriptions_are_retained(self):
        for raw in ['{', 'null', '{}', '{"options":{}}', '{"options":[1,[],{"votes":[null,{}]}]}']:
            item = dict(id="vote", type="poll", description=raw)
            self.assertEqual(voters([item]), [])
            self.assertIs(remove_votes(item, lambda uid: uid == "x"), item)
            self.assertEqual(merge_votes([item], [item], "x"), [item])
