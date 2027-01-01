import json
import unittest
from unittest.mock import AsyncMock, MagicMock

from base.domain.chat.chats import bounds, listing, page, read_cursor


class ChatPageTests(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        self.owner = {"userId": "me", "activities": {"chats": 7}}
        self.database = MagicMock()
        self.rows = self.database.chats
        self.window = self.rows.find.return_value
        self.window.sort.return_value = self.window.skip.return_value = self.window.limit.return_value = self.window
        self.window.to_list = AsyncMock(return_value=[{"id": "a", "title": " Ada "}])
        self.rows.count_documents = AsyncMock(return_value=3_000_000_000)
        self.match = {"ownerUserId": "me", "archivedAtIso": None}

    async def test_combined_contexts_include_owner_dates_and_stable_order(self):
        result = await listing(self.database, self.owner, {
            "contextFilter": " contacts,appSupport,unknown ", "cursor": " 2 ", "limit": "110",
            "sort": " Relevance ", "sortDirection": "ASC", "rangeStartIso": " 2026-03-01 ", "rangeEndIso": "2026-04-01",
        })
        self.assertEqual((result["chats"], result["total"], result["nextCursor"]), (7, 3, None))
        self.assertEqual(result["items"][0]["title"], "Ada")
        self.rows.find.assert_called_once_with({
            **self.match, "channelType": {"$in": ["contact", "appSupport", "supportCase"]},
            "dateIso": {"$gte": "2026-03-01", "$lte": "2026-04-01"},
        }, None)
        self.window.skip.assert_called_once_with(2)
        self.window.limit.assert_called_once_with(100)
        self.window.sort.assert_called_once_with([("unread", 1), ("dateIso", -1), ("id", 1)])
        await listing(self.database, self.owner, {"contextFilter": "contacts"})
        self.rows.find.assert_called_with({**self.match, "channelType": "contact"}, None)
        await listing(self.database, self.owner, {"contextFilter": "service", "limit": "1"}, True)
        self.rows.find.assert_called_with({**self.match, "channelType": {"$in": ["appSupport", "supportCase"]}}, None)
        self.window.limit.assert_called_with(100)
        self.rows.count_documents.assert_not_called()

    def test_bounds_and_invalid_cursor_values(self):
        for raw in ("-2", "2147483648", "1_2", "1.2", "", "garbage"):
            self.assertEqual(bounds({"cursor": raw, "limit": "-1"}), (0, 10))
        self.assertEqual(bounds({"cursor": " +002 ", "limit": "3"}), (2, 3))
        self.assertEqual(page([{}], 7, 3_000_000_000), {"items": [{}], "total": 2147483647, "nextCursor": "8"})
        for raw in ("{", "{}", '{"id":1}', '{"id":"a","at":1}', '{"id":"a","unread":2147483648}', '{"id":"a","unread":true}'):
            self.assertEqual(read_cursor(raw), {})

    async def test_missing_date_only_uses_numeric_cursor_on_first_page(self):
        anchor = '{"id":"a","at":"when","unread":2}'
        for cursor in ("", anchor):
            for item in ({"id": "a", "dateIso": "when", "unread": 2}, {"id": "a"}):
                self.window.to_list.return_value = [item, {"id": "b"}] if cursor else [item]
                result = await listing(self.database, self.owner, {"cursor": cursor, "limit": "1"})
                self.assertEqual(result["total"], 2147483647)
                self.assertEqual(len(result["items"]), 1)
                self.assertEqual(result["nextCursor"], anchor if "dateIso" in item else None if cursor else "1")
                self.window.limit.assert_called_with(2 if cursor else 1)

    async def test_continuations_respect_ties_and_missing_unread_values(self):
        for direction, op in (("asc", "$gt"), ("desc", "$lt")):
            for unread in (None, 2):
                cursor = json.dumps({"id": "a", "at": "d", "unread": unread})
                q = {"cursor": cursor, "sortDirection": direction}
                result = await listing(self.database, self.owner, {**q, "secondaryFilter": "relevant"})
                self.assertIsNone(result["nextCursor"])
                choices = [{"unread": unread, "dateIso": {"$lt": "d"}}, {"unread": unread, "dateIso": "d", "id": {"$gt": "a"}}]
                if unread is not None:
                    choices.append({"unread": {op: unread}})
                    if direction == "desc":
                        choices.append({"unread": None})
                elif direction == "asc":
                    choices.append({"unread": {"$ne": None}})
                self.rows.find.assert_called_with({"$and": [self.match, {"$or": choices}]}, None)
                self.rows.count_documents.assert_awaited_with(self.match)
                await listing(self.database, self.owner, q)
                self.assertEqual(self.rows.find.call_args.args[0]["$and"][1]["$or"][0], {"dateIso": {op: "d"}})
