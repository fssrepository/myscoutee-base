using System;
using System.Collections.Generic;
using System.Reflection;
using System.IO;
using System.Security.Cryptography;
using System.Text;
using System.Threading.Tasks;
using Microsoft.AspNetCore.Http;
using Microsoft.VisualStudio.TestTools.UnitTesting;
using StackExchange.Redis;

namespace MyScoutee.Tests;

[TestClass]
[DoNotParallelize]
public sealed class OperatorLoginTest
{
    [TestMethod]
    public async Task FirebaseUsesProfileDefaultsAndRequiresAProjectBeforeLogin()
    {
        const string enabled = "FIREBASE_ENABLED", path = "FIREBASE_SERVICE_ACCOUNT_PATH", profile = "SPRING_PROFILES_ACTIVE";
        var prior = new Dictionary<string, string?>();
        var file = Path.GetTempFileName();
        try
        {
            foreach (var name in new[] { enabled, path, profile })
            {
                prior[name] = Environment.GetEnvironmentVariable(name);
                Environment.SetEnvironmentVariable(name, null);
            }
            Environment.SetEnvironmentVariable(profile, "prod");
            Assert.IsTrue(Credentials.FirebaseEnabled);
            Assert.AreEqual("/run/secrets/firebase-service-account.json", Credentials.FirebaseAccountPath);
            Environment.SetEnvironmentVariable(profile, "dev");
            Assert.IsFalse(Credentials.FirebaseEnabled);
            Assert.AreEqual("../../secrets/firebase-service-account.json", Credentials.FirebaseAccountPath);
            await File.WriteAllTextAsync(file, "{}");
            Environment.SetEnvironmentVariable(path, file);
            var ctx = new DefaultHttpContext();
            ctx.Items[typeof(Clients)] = new MongoRead.Script("deploymentConfigurations") { Rows = [] }.Database();
            ctx.Request.Headers.Authorization = "Bearer fixture";
            var login = typeof(Bootstrap).Assembly.GetType("MyScoutee.Identity", true)
                .GetMethod("Firebase", BindingFlags.NonPublic | BindingFlags.Static);
            foreach (var value in new[] { "false", "TRUE" })
            {
                Environment.SetEnvironmentVariable(enabled, value);
                Assert.AreEqual(value == "TRUE", Credentials.FirebaseEnabled);
                Assert.AreEqual(file, Credentials.FirebaseAccountPath);
                var error = await Assert.ThrowsAsync<BadHttpRequestException>(() => (Task)login.Invoke(null, [ctx])!);
                Assert.AreEqual(401, error.StatusCode);
            }
        }
        finally
        {
            File.Delete(file);
            foreach (var (name, value) in prior) Environment.SetEnvironmentVariable(name, value);
        }
    }

    [TestMethod]
    public async Task LoginFailuresKeepTheInitialExpiryAndSuccessResetsTheWindow()
    {
        const string email = "operator-0123456789abcdef01234567@deployment.invalid";
        static string Hash(string value) => Convert.ToHexStringLower(SHA256.HashData(Encoding.UTF8.GetBytes(value)));
        string expected = Hash("fixture");
        var key = "login:bootstrap:" + Hash(email + ":" + expected);
        long now = 0, count = 0, until = 0;
        bool race = false;
        var redis = MongoRead.Mock<IDatabase>((method, args) =>
        {
            if (method.Name == "CreateTransaction")
            {
                var increment = new TaskCompletionSource<long>();
                var expiry = new TaskCompletionSource<bool>();
                return MongoRead.Mock<ITransaction>((operation, parameters) =>
                {
                    if (operation.Name == "ExecuteAsync")
                    {
                        increment.SetResult(race ? 6 : ++count);
                        expiry.SetResult(until == 0);
                        if (until == 0) until = now + 60;
                        return Task.FromResult(true);
                    }
                    Assert.AreEqual(key, parameters[0].ToString());
                    if (operation.Name == "StringIncrementAsync") return increment.Task;
                    Assert.AreEqual("KeyExpireAsync", operation.Name);
                    Assert.AreEqual(TimeSpan.FromMinutes(1), parameters[1]);
                    Assert.AreEqual(ExpireWhen.HasNoExpiry, parameters[2]);
                    return expiry.Task;
                });
            }
            Assert.AreEqual(key, args[0].ToString());
            if (method.Name == "StringGetAsync")
            {
                if (now >= until) count = until = 0;
                return Task.FromResult((RedisValue)count);
            }
            Assert.AreEqual("KeyDeleteAsync", method.Name);
            count = until = 0;
            return Task.FromResult(true);
        });
        using var services = RedisFixture.Services(redis);
        var ctx = new DefaultHttpContext { RequestServices = services };
        var password = typeof(Bootstrap).Assembly.GetType("MyScoutee.Identity", true)
            .GetMethod("Password", BindingFlags.NonPublic | BindingFlags.Static)
            .CreateDelegate<Func<HttpContext, string, string, Task>>();
        async Task Reject(int status, string raw = "wrong", string user = email)
        {
            var error = await Assert.ThrowsAsync<BadHttpRequestException>(() => password(ctx, user, raw));
            Assert.AreEqual(status, error.StatusCode);
        }
        var original = new Dictionary<string, string>();
        void Set(string name, string value)
        {
            original[name] = Environment.GetEnvironmentVariable(name);
            Environment.SetEnvironmentVariable(name, value);
        }
        try
        {
            Set("OPERATOR_BOOTSTRAP_ALLOW_INSECURE", "false");
            Set("OPERATOR_BOOTSTRAP_PASSWORD_SHA256", expected);
            Set("OPERATOR_USER", email);
            Set("OPERATOR_BOOTSTRAP_EMAIL", email);
            await Reject(426);
            ctx.Request.Headers["X-Forwarded-Proto"] = "HTTPS, http";
            await Reject(404, user: "other@example.org");
            await Reject(401, "   ");
            Assert.AreEqual(0L, count);
            await Reject(401);
            now = 50;
            for (int i = 0; i < 4; i++) await Reject(401);
            now = 59;
            await Reject(429, "fixture");
            Assert.AreEqual(60L, until);
            now = 60;
            await Reject(401);
            ctx.Request.Scheme = "https";
            await password(ctx, email, "fixture");
            Assert.AreEqual(0L, count);
            race = true;
            await Reject(429);
        }
        finally
        {
            foreach (var (name, value) in original) Environment.SetEnvironmentVariable(name, value);
        }
    }
}
