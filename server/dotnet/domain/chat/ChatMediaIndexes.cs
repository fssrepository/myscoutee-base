namespace MyScoutee;

public static class ChatMediaIndexes
{
    public static async Task Ensure(IMongoDatabase db, CancellationToken token)
    {
        var indexes = new[] { "url", "previewUrl" }.Select(field => new CreateIndexModel<Doc>(
            Builders<Doc>.IndexKeys.Ascending("attachments." + field),
            new CreateIndexOptions { Name = "media_attachments_" + field, Sparse = true }));
        await db.Table("chatMessages").Indexes.CreateManyAsync(indexes, cancellationToken: token);
    }
}
