using System;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using System.Reflection;
using System.Threading;
using System.Threading.Tasks;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.Routing;
using Microsoft.VisualStudio.TestTools.UnitTesting;
using MongoDB.Bson;
using MongoDB.Bson.Serialization;
using MongoDB.Bson.Serialization.Serializers;
using MongoDB.Driver;
using MongoDB.Driver.Core.Clusters;
using MongoDB.Driver.Core.Connections;
using MongoDB.Driver.Core.Servers;

namespace MyScoutee.Tests;

// Exercise the real ASP.NET endpoint binder and the driver's fluent query API.
// Only the database and collection calls return scripted values.
public class MongoRead : DispatchProxy
{
    Func<MethodInfo, object[], object> invoke;
    protected override object Invoke(MethodInfo method, object[] args) => invoke(method, args);

    internal static MongoWriteException WriteFailure(int code)
    {
        var connection = new ConnectionId(new ServerId(new ClusterId(), new System.Net.DnsEndPoint("mock", 27017)));
        // The driver only exposes an internal constructor for a server write error.
        var category = code == 11000 ? ServerErrorCategory.DuplicateKey : ServerErrorCategory.Uncategorized;
        var error = (WriteError)Activator.CreateInstance(typeof(WriteError), BindingFlags.Instance | BindingFlags.NonPublic,
            null, new object[] { category, code, "write", new BsonDocument() }, null);
        return new MongoWriteException(connection, error, null, null);
    }

    internal static T Mock<T>(Func<MethodInfo, object[], object> handler) where T : class
    {
        var proxy = Create<T, MongoRead>();
        ((MongoRead)(object)proxy).invoke = handler;
        return proxy;
    }

    sealed class Cursor<T>(List<T> rows) : IAsyncCursor<T>
    {
        bool read;
        public IEnumerable<T> Current => rows;
        public bool MoveNext(CancellationToken cancellationToken = default)
        {
            if (read) return false;
            read = true;
            return true;
        }
        public Task<bool> MoveNextAsync(CancellationToken cancellationToken = default) =>
            Task.FromResult(MoveNext(cancellationToken));
        public void Dispose() { }
    }

    public sealed class Script(string collection)
    {
        public List<BsonDocument> Rows = [];
        public List<BsonValue> DistinctValues;
        public List<BsonDocument> TransactionRows;
        public long? Total;
        public string Failure;
        public Script Related;
        public Func<BsonDocument, BsonDocument, UpdateResult> Update;
        public Func<BsonDocument, BsonArray, UpdateResult> PipelineUpdate;
        public Func<BsonDocument, BsonValue, FindOneAndUpdateOptions<BsonDocument, BsonDocument>, BsonDocument> FindAndUpdate;
        public Action<BsonDocument> Insert;
        public Func<BsonDocument, BsonDocument, ReplaceOneResult> Replace;
        public Action<IEnumerable<WriteModel<BsonDocument>>> Bulk;
        public int[] BulkUpserts;
        public Func<BsonDocument, List<BsonDocument>> SelectRows;
        public IList<BsonDocument> Pipeline;
        public int Finds;
        public int Counts;
        public BsonDocument Filter;
        public BsonDocument CountFilter;
        public FindOptions<BsonDocument, BsonDocument> Options;
        public readonly RenderArgs<BsonDocument> Render = new(BsonDocumentSerializer.Instance, BsonSerializer.SerializerRegistry);

        object Execute(MethodInfo method, object[] args)
        {
            bool transaction = args.FirstOrDefault() is IClientSessionHandle;
            if (transaction) args = args[1..];
            switch (method.Name)
            {
                case "get_Database": return Database();
                case "get_DocumentSerializer": return BsonDocumentSerializer.Instance;
                case "get_Settings": return new MongoCollectionSettings();
                case "InsertOneAsync" when Insert != null:
                    Insert((BsonDocument)args[0]);
                    return Task.CompletedTask;
                case "ReplaceOneAsync" when Replace != null:
                    return Task.FromResult(Replace(((FilterDefinition<BsonDocument>)args[0]).Render(Render), (BsonDocument)args[1]));
                case "BulkWriteAsync" when Bulk != null:
                    var writes = ((IEnumerable<WriteModel<BsonDocument>>)args[0]).ToList();
                    Bulk(writes);
                    if (BulkUpserts == null) return Task.FromResult<BulkWriteResult<BsonDocument>>(null);
                    // The driver only constructs individual upsert receipts internally.
                    var upserts = BulkUpserts.Select(index => (BulkWriteUpsert)Activator.CreateInstance(
                        typeof(BulkWriteUpsert), BindingFlags.Instance | BindingFlags.NonPublic | BindingFlags.Public,
                        null, [index, new BsonString("new-" + index)], null)).ToList();
                    return Task.FromResult<BulkWriteResult<BsonDocument>>(new BulkWriteResult<BsonDocument>.Acknowledged(
                        writes.Count, writes.Count - upserts.Count, 0, 0, 0, writes, upserts));
                case "UpdateManyAsync" when Update != null || PipelineUpdate != null:
                case "UpdateOneAsync" when Update != null:
                case "FindOneAndUpdateAsync" when FindAndUpdate != null:
                    var filter = ((FilterDefinition<BsonDocument>)args[0]).Render(Render);
                    var change = ((UpdateDefinition<BsonDocument>)args[1]).Render(Render);
                    if (method.Name == "UpdateManyAsync" && change.IsBsonArray)
                        return Task.FromResult(PipelineUpdate(filter, change.AsBsonArray));
                    if (method.Name != "FindOneAndUpdateAsync") return Task.FromResult(Update(filter, change.AsBsonDocument));
                    return Task.FromResult(FindAndUpdate(filter, change,
                        (FindOneAndUpdateOptions<BsonDocument, BsonDocument>)args[2]));
                case "AggregateAsync":
                    Pipeline = ((PipelineDefinition<BsonDocument, BsonDocument>)args[0]).Render(Render).Documents;
                    if (Failure == "aggregate") throw new MongoException("aggregate");
                    return Task.FromResult<IAsyncCursor<BsonDocument>>(new Cursor<BsonDocument>(Rows));
                case "DistinctAsync" when DistinctValues != null:
                    Filter = ((FilterDefinition<BsonDocument>)args[1]).Render(Render);
                    return Task.FromResult<IAsyncCursor<BsonValue>>(new Cursor<BsonValue>(DistinctValues));
                case "FindAsync":
                    Finds++;
                    if (Failure == "find") throw new MongoException("find");
                    Filter = ((FilterDefinition<BsonDocument>)args[0]).Render(Render);
                    Options = (FindOptions<BsonDocument, BsonDocument>)args[1];
                    return Task.FromResult<IAsyncCursor<BsonDocument>>(new Cursor<BsonDocument>(SelectRows?.Invoke(Filter) ?? (transaction ? TransactionRows ?? Rows : Rows)));
                case "CountDocumentsAsync":
                    Counts++;
                    CountFilter = ((FilterDefinition<BsonDocument>)args[0]).Render(Render);
                    if (Failure == "count") throw new MongoException("count");
                    Assert.IsTrue(Total.HasValue, "Unexpected count");
                    return Task.FromResult(Total.Value);
                default: throw new AssertFailedException("Unexpected collection operation " + method.Name);
            }
        }

        static IClientSessionHandle Session()
        {
            IClientSessionHandle session = null;
            session = Mock<IClientSessionHandle>((method, args) => {
                if (method.Name == "Dispose") return null;
                Assert.AreEqual("WithTransactionAsync", method.Name);
                return ((Delegate)args[0]).DynamicInvoke(session, args[^1]);
            });
            return session;
        }

        public IMongoDatabase Database() => Mock<IMongoDatabase>((method, args) => {
            if (method.Name == "get_Client") return Mock<IMongoClient>((call, _) => {
                Assert.AreEqual("StartSessionAsync", call.Name);
                return Task.FromResult(Session());
            });
            Assert.AreEqual("GetCollection", method.Name);
            if (Related != null && !Equals(collection, args[0]))
                return Related.Database().GetCollection<BsonDocument>((string)args[0]);
            Assert.AreEqual(collection, args[0]);
            return Mock<IMongoCollection<BsonDocument>>(Execute);
        });

        public Task<DefaultHttpContext> Get(WebApplication app, string path, string query = "", BsonDocument actor = null,
            Action<DefaultHttpContext> prepare = null) => Request(app, "GET", path, query, actor, prepare);

        public async Task<DefaultHttpContext> Request(WebApplication app, string method, string path, string query = "",
            BsonDocument actor = null, Action<DefaultHttpContext> prepare = null)
        {
            var route = ((IEndpointRouteBuilder)app).DataSources.SelectMany(s => s.Endpoints)
                .OfType<RouteEndpoint>().Single(e => e.RoutePattern.RawText == path &&
                    e.Metadata.GetMetadata<IHttpMethodMetadata>().HttpMethods.Contains(method));
            var ctx = new DefaultHttpContext { RequestServices = app.Services };
            ctx.Request.Method = method;
            ctx.Request.Path = path;
            ctx.Request.QueryString = new QueryString(query);
            ctx.Response.Body = new MemoryStream();
            if (actor != null) ctx.Items["DelegatedActor"] = actor;
            ctx.Items[typeof(Clients)] = Database();
            prepare?.Invoke(ctx);
            await route.RequestDelegate(ctx);
            ctx.Response.Body.Position = 0;
            return ctx;
        }
    }
}
