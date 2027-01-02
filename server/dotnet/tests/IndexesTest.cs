using System.Linq;
using System.Threading.Tasks;
using Microsoft.VisualStudio.TestTools.UnitTesting;
using MongoDB.Driver;

namespace MyScoutee.Tests;

[TestClass]
public sealed class IndexesTest
{
    [TestMethod]
    public async Task OnlySparseAttachmentIndexesAreCreated()
    {
        using var mocks = new IndexDatabase();
        await ChatMediaIndexes.Ensure(mocks.Database(), default);
        CollectionAssert.AreEqual(new[] { "CreateManyAsync" }, mocks.Calls);
    }

    [TestMethod]
    public async Task GroupConstraintPrecedesRetirementOfPreviousRuleIndex()
    {
        string[] actions = ["CreateOneAsync", "ListAsync", "DropOneAsync"];
        foreach (var step in actions.Concat(["migrated", "concurrent", "ok"]))
        {
            using var mocks = new IndexDatabase(step);
            var operation = NotificationIndexes.EnsureRules(mocks.Database(), default);
            if (actions.Contains(step)) await Assert.ThrowsAsync<MongoCommandException>(() => operation);
            else await operation;
            var expected = step switch { "CreateOneAsync" => 1, "migrated" or "ListAsync" => 2, _ => 3 };
            CollectionAssert.AreEqual(actions.Take(expected).Prepend("pending").ToArray(), mocks.Calls);
        }
    }
}
