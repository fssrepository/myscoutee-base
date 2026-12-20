<?php
declare(strict_types=1);
namespace MyScoutee;
use MongoDB\Database;
use Workerman\Timer;

final class Catalog
{
    private array $entries = [];
    private ?array $settings = null;
    private ?\MongoDB\ChangeStream $changes = null;
    public function __construct(private Database $db)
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
                    [['$match' => ["ns.coll" => ['$in' => ["i18n_messages", "i18n_bundles", "appSettings"]]]]],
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
    return $ctx->server->catalogs[spl_object_id($ctx->db)] ??= new Catalog($ctx->db);
}
function message(Context $ctx, string $key): ?string
{
    $cache = catalog($ctx);
    return $cache->load(language($ctx))["data"][$key] ?? ($cache->load("en")["data"][$key] ?? null);
}
function localization(Server $app): void
{
    $app->route("GET", "/i18n/bundle", function (Context $ctx) {
        $bundle = catalog($ctx)->load(language($ctx));
        $bundle["data"] = ($ctx->query["version"] ?? null) === $bundle["version"] ? null : (object) $bundle["data"];
        return json($bundle, 200, ["Cache-Control" => "no-store"]);
    });
}
