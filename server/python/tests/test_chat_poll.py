import json
import unittest

from base.domain.chat.polls import merge_votes, remove_votes, voters


def poll(yes, no):
    options = [None, dict(id="yes", votes=yes), dict(id="no", votes=no), dict(id="maybe")]
    return dict(id="vote", type="poll", title="Choose", description=json.dumps(dict(options=options), separators=(",", ":")))


class ChatPollTests(unittest.TestCase):
    def test_vote_preserves_hidden_members_and_other_attachments(self):
        a, b, c = dict(userId="a", name="Alex"), dict(userId="b"), dict(userId="c")
        image = dict(id="other", type="image")
        old = poll([a, c], [b])
        stored = [image, dict(old, id="second"), old]
        self.assertEqual(remove_votes(old, lambda uid: uid == "a"), poll([c], [b]))
        submitted = dict(poll([b, dict(userId="forged")], []), title="Replaced")
        updated = merge_votes(stored, [image, submitted], "b")
        self.assertEqual(updated, [image, stored[1], poll([a, c, b], [])])
        self.assertEqual(voters([updated[2]]), ["a", "c", "b"])
        self.assertEqual(voters(updated), ["a", "c", "b"])
        self.assertEqual(merge_votes(updated, [poll([], [])], "b")[2], poll([a, c], []))
        self.assertEqual(stored[2], poll([a, c], [b]))
        self.assertEqual(merge_votes(stored, [image], "b"), [image])
        self.assertEqual(merge_votes([], [submitted], "b"), [submitted])

    def test_legacy_and_unchanged_poll_descriptions_are_retained(self):
        for raw in ['{', 'null', '{}', '{"options":{}}', '{"options":[1,[],{"votes":[null,{}]}]}']:
            item = dict(id="vote", type="poll", description=raw)
            self.assertEqual(voters([item]), [])
            self.assertIs(remove_votes(item, lambda uid: uid == "x"), item)
            self.assertEqual(merge_votes([item], [item], "x"), [item])
