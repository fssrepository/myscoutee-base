<?php
declare(strict_types=1);
namespace MyScoutee;
use GuzzleHttp\Client;
use MongoDB\Database;
use Workerman\Timer;

final class Catalog
{
    public const PATH = "/_internal/v1/localization/bundle";
    private const PREFIX = "MYSCOUTEE_REMOTE_LOCALIZATION_";
    private array $entries = [];

    public static function credential(): string
    {
        $token = getenv(self::PREFIX . "READ_TOKEN");
        if (!$token || !preg_match('/^[a-zA-Z0-9_-]{43,128}$/D', $token)) {
            reject(503);
        }
        return "Bearer " . $token;
    }

    private static function consumer(): bool
    {
        return !in_array(getenv("MYSCOUTEE_ASSEMBLY") ?: "monolith", ["monolith", "communication"], true);
    }

    private function remote(string $lang): array
    {
        $origin = rtrim(getenv(self::PREFIX . "URL") ?: "", "/");
        $url = parse_url($origin);
        if (empty($url["host"]) || array_intersect(["user", "pass", "path", "query", "fragment"], array_keys($url)) ||
            ($url["scheme"] !== "https" && !($url["scheme"] === "http" && getenv(self::PREFIX . "ALLOW_INSECURE_HTTP") === "true"))) {
            reject(503);
        }
        $previous = $this->entries[$lang] ?? null;
        $result = (new Client())->get($origin . self::PATH, [
            "query" => ["lang" => $lang, "version" => $previous["version"] ?? ""],
            "headers" => ["Authorization" => self::credential(), "X-MyScoutee-Session-Mode" => $this->demo ? "DEMO" : "REAL"],
            "allow_redirects" => false, "proxy" => "", "timeout" => 10, "connect_timeout" => 2, "stream" => true,
        ]);
        if ($result->getStatusCode() !== 200) reject(503);
        $raw = \GuzzleHttp\Psr7\Utils::copyToString($result->getBody(), (2 << 20) + 1);
        if (strlen($raw) > (2 << 20)) reject(503);
        $bundle = json_decode($raw, true, flags: JSON_THROW_ON_ERROR);
        if (($bundle["lang"] ?? null) !== $lang || !is_string($bundle["version"] ?? null)) reject(503);
        if (array_key_exists("data", $bundle) && $bundle["data"] === null && $previous && $bundle["version"] === $previous["version"]) return $previous;
        if (!is_array($bundle["data"] ?? null)) reject(503);
        return $this->entries[$lang] = $bundle;
    }
    private ?array $settings = null;
    private ?\MongoDB\ChangeStream $changes = null;
    public function __construct(private Database $db, private bool $demo)
    {
        if (getenv("MONGODB_REPLICA_SET")) {
            Timer::add(1, $this->poll(...));
        }
    }
    private function poll(): void
    {
        try {
            if (!$this->changes) {
                $this->changes = $this->db->watch(
                    [['$match' => ["ns.coll" => ['$in' => self::consumer() ? ["appSettings"] : ["i18n_messages", "i18n_bundles", "appSettings"]]]]],
                    ["maxAwaitTimeMS" => 1],
                );
                $this->changes->rewind();
            } else {
                $this->changes->next();
                if (!$this->changes->valid()) {
                    return;
                }
            }
        } catch (\Throwable) {
            $this->changes = null;
        }
        $this->entries = [];
        $this->settings = null;
    }
    public function load(string $lang): array
    {
        if (self::consumer()) return $this->remote($lang);
        if (!isset($this->entries[$lang])) {
            $meta = $this->db->i18n_bundles->findOne(["lang" => $lang]);
            $data = [];
            foreach (
                $this->db->i18n_messages->find(
                    ["lang" => $lang],
                    ["projection" => ["_id" => 0, "key" => 1, "value" => 1]],
                )
                as $row
            ) {
                $data[$row["key"]] = $row["value"];
            }
            $this->entries[$lang] = ["lang" => $lang, "version" => $meta["version"] ?? "", "data" => $data];
        }
        return $this->entries[$lang];
    }
    public function setSettings(array $value): void
    {
        $this->settings = $value;
    }
    public function settings(): array
    {
        return $this->settings ??= $this->db->appSettings->findOne([]) ?? [];
    }
}
function catalog(Context $ctx): Catalog
{
    return $ctx->server->catalogs[spl_object_id($ctx->db)] ??= new Catalog($ctx->db, $ctx->db !== $ctx->server->real);
}
function message(Context $ctx, string $key): ?string
{
    $cache = catalog($ctx);
    return $cache->load(language($ctx))["data"][$key] ?? ($cache->load("en")["data"][$key] ?? null);
}
function localization(Server $app): void
{
    if (getenv("MYSCOUTEE_ASSEMBLY") === "communication") {
        $app->route("GET", Catalog::PATH, function (Context $ctx) {
            if (!hash_equals(Catalog::credential(), $ctx->request->header("authorization", ""))) reject(401);
            $db = match ($ctx->request->header("x-myscoutee-session-mode", "")) {
                "REAL" => $ctx->server->real,
                "DEMO" => $ctx->server->demo,
                default => reject(400),
            };
            $cache = $ctx->server->catalogs[spl_object_id($db)] ??= new Catalog($db, $db !== $ctx->server->real);
            $bundle = $cache->load(language($ctx, text($ctx->query, "acceptLanguage")));
            $bundle["data"] = $bundle["version"] !== "" && ($ctx->query["version"] ?? null) === $bundle["version"] ? null : (object) $bundle["data"];
            return json($bundle, 200, ["Cache-Control" => "no-store"]);
        });
    }
    $app->route("GET", "/i18n/bundle", function (Context $ctx) {
        $bundle = catalog($ctx)->load(language($ctx));
        $bundle["data"] = ($ctx->query["version"] ?? null) === $bundle["version"] ? null : (object) $bundle["data"];
        return json($bundle, 200, ["Cache-Control" => "no-store"]);
    });
}
