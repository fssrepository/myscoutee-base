using Amazon.S3.Model;
namespace MyScoutee;

public static partial class Assets
{
    static readonly HashSet<string> Permanent = new("AccessDenied InvalidAccessKeyId SignatureDoesNotMatch InvalidArgument InvalidRequest InvalidBucketName NoSuchBucket MethodNotAllowed HTTP_400 HTTP_401 HTTP_403 HTTP_404 HTTP_405".Split(' '));
    public static async Task<int> DeleteBatch(IMongoDatabase db, bool demo, DateTime now)
    {
        var rows = db.Table("mediaDeletions");
        await rows.UpdateManyAsync(new Doc { { "baseGroupId", BsonNull.Value }, { "status", "processing" }, { "attempts", new Doc("$gte", 3) }, { "nextAttemptAt", new Doc("$lte", now) } }, new Doc { { "$set", new Doc { { "status", "failed" }, { "lastError", "OutcomeUnknown" } } }, { "$unset", new Doc { { "nextAttemptAt", "" }, { "claim", "" } } } });
        var due = new Doc { { "baseGroupId", BsonNull.Value }, { "status", new Doc("$in", new BsonArray { "pending", "retry", "processing" }) }, { "attempts", new Doc("$lt", 3) }, { "nextAttemptAt", new Doc("$lte", now) } };
        var ids = await rows.Find(due).Sort(new Doc { { "nextAttemptAt", 1 }, { "_id", 1 } }).Limit(100).Project<Doc>(new Doc("_id", 1)).ToListAsync();
        if (ids.Count == 0) return 0;
        var claim = Guid.NewGuid().ToString();
        due["_id"] = new Doc("$in", new BsonArray(ids.Select(row => row["_id"])));
        await rows.UpdateManyAsync(due, new Doc { { "$set", new Doc { { "claim", claim }, { "status", "processing" }, { "nextAttemptAt", now.AddMinutes(2) } } }, { "$inc", new Doc("attempts", 1) } });
        var items = await rows.Find(new Doc { { "_id", due["_id"] }, { "claim", claim } }).ToListAsync();
        if (items.Count == 0) return 0;
        var keys = items.Select(r => r.Text("key")).Distinct().ToList();
        var errors = new Dictionary<string, string>();
        try
        {
            foreach (var key in keys) Validate(key);
            var result = await Client.Value.DeleteObjectsAsync(new DeleteObjectsRequest { BucketName = Bucket, Objects = keys.Select(k => new KeyVersion { Key = k }).ToList(), Quiet = true });
            foreach (var e in result.DeleteErrors ?? []) errors[e.Key] = e.Code ?? "Unknown";
        }
        catch { foreach (var key in keys) errors[key] = "OutcomeUnknown"; }
        var ok = new BsonArray();
        var writes = new List<WriteModel<Doc>>();
        foreach (var row in items)
        {
            if (!errors.TryGetValue(row.Text("key"), out var code)) { ok.Add(row["_id"]); continue; }
            var final = row.CountOf("attempts") >= 3 || Permanent.Contains(code);
            var fields = new Doc { { "status", final ? "failed" : "retry" }, { "lastError", code } };
            var unset = new Doc("claim", "");
            if (final) unset["nextAttemptAt"] = ""; else fields["nextAttemptAt"] = now.AddMinutes(1);
            writes.Add(new UpdateOneModel<Doc>(new Doc { { "_id", row["_id"] }, { "claim", claim } }, new Doc { { "$set", fields }, { "$unset", unset } }));
        }
        if (ok.Count > 0) writes.Add(new DeleteManyModel<Doc>(new Doc { { "_id", new Doc("$in", ok) }, { "claim", claim } }));
        await rows.BulkWriteAsync(writes, new BulkWriteOptions { IsOrdered = false });
        return ok.Count;
    }
}
