using System.Reflection;
using System.Runtime.CompilerServices;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.VisualStudio.TestTools.UnitTesting;
using StackExchange.Redis;

namespace MyScoutee.Tests;

internal static class RedisFixture
{
    internal static ServiceProvider Services(IDatabase redis)
    {
        var connection = MongoRead.Mock<IConnectionMultiplexer>((method, _) =>
        {
            Assert.AreEqual("GetDatabase", method.Name);
            return redis;
        });
        var store = (Bootstrap.Store)RuntimeHelpers.GetUninitializedObject(typeof(Bootstrap.Store));
        typeof(Bootstrap.Store).GetField("<Redis>k__BackingField", BindingFlags.NonPublic | BindingFlags.Instance)
            .SetValue(store, connection);
        return new ServiceCollection().AddSingleton(store).AddSingleton<Catalog>().BuildServiceProvider();
    }
}
