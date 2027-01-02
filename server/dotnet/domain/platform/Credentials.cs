using System.Security.Cryptography;
using System.Text;
namespace MyScoutee;

public static class Credentials
{
    public static bool FirebaseEnabled =>
        Environment.GetEnvironmentVariable("FIREBASE_ENABLED")?.Equals("true", StringComparison.OrdinalIgnoreCase) ?? Production;

    public static string FirebaseAccountPath => Environment.GetEnvironmentVariable("FIREBASE_SERVICE_ACCOUNT_PATH") ??
        (Production ? "/run/secrets/firebase-service-account.json" : "../../secrets/firebase-service-account.json");

    static (AesGcm Cipher, string Id) Master()
    {
        var path = Env("OPERATOR_CONFIGURATION_MASTER_KEY_PATH", "/etc/myscoutee/configuration/deployment-master-key");
        try
        {
            var file = new FileInfo(path);
            if (!file.Exists || file.LinkTarget != null || file.Length > 4096) throw Reject(503);
            using var stream = file.OpenRead();
            var raw = new byte[file.Length]; stream.ReadExactly(raw);
            var value = Encoding.UTF8.GetString(raw).Trim();
            byte[] key;
            try { key = value.Length == 64 ? Convert.FromHexString(value) : Convert.FromBase64String(value.PadRight((value.Length + 3) / 4 * 4, '=')); }
            catch (FormatException) when (raw.Length == 32) { key = raw; }
            try
            {
                if (key.Length != 32) throw Reject(503);
                return (new AesGcm(key, 16), "sha256:" + Convert.ToHexStringLower(SHA256.HashData(key)));
            }
            finally { CryptographicOperations.ZeroMemory(key); CryptographicOperations.ZeroMemory(raw); }
        }
        catch (Exception e) when (e is IOException or UnauthorizedAccessException or FormatException) { throw Reject(503); }
    }
    static byte[] Aad(string purpose) => Encoding.UTF8.GetBytes("myscoutee/deployment-configuration/v1/" + purpose);
    public static Doc Seal(string purpose, string value)
    {
        var (cipher, id) = Master();
        using (cipher)
        {
            var nonce = RandomNumberGenerator.GetBytes(12);
            var plain = Encoding.UTF8.GetBytes(value);
            var bytes = new byte[plain.Length + 16];
            try { cipher.Encrypt(nonce, plain, bytes.AsSpan(0, plain.Length), bytes.AsSpan(plain.Length), Aad(purpose)); }
            finally { CryptographicOperations.ZeroMemory(plain); }
            return new Doc { { "algorithm", "AES-256-GCM" }, { "keyId", id }, { "nonce", Convert.ToBase64String(nonce) }, { "ciphertext", Convert.ToBase64String(bytes) } };
        }
    }
    public static string Unseal(string purpose, Doc env)
    {
        var (cipher, id) = Master();
        using (cipher)
        {
            try
            {
                if (env.Text("algorithm") != "AES-256-GCM" || env.Text("keyId") != id) throw Reject(503);
                var nonce = Convert.FromBase64String(env.Text("nonce"));
                var bytes = Convert.FromBase64String(env.Text("ciphertext"));
                if (nonce.Length != 12 || bytes.Length < 16) throw Reject(503);
                var plain = new byte[bytes.Length - 16];
                try
                {
                    cipher.Decrypt(nonce, bytes.AsSpan(0, plain.Length), bytes.AsSpan(plain.Length), plain, Aad(purpose));
                    return Encoding.UTF8.GetString(plain);
                }
                finally { CryptographicOperations.ZeroMemory(plain); }
            }
            catch (Exception e) when (e is FormatException or CryptographicException) { throw Reject(503); }
        }
    }
}
