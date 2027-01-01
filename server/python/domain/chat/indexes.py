from pymongo import IndexModel


async def ensure_media_indexes(db):
    await db.chatMessages.create_indexes([
        IndexModel([("attachments." + field, 1)], name="media_attachments_" + field, sparse=True)
        for field in ("url", "previewUrl")
    ])
