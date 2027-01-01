<?php
declare(strict_types=1);
namespace MyScoutee;

require __DIR__ . "/../../vendor/autoload.php";
require __DIR__ . "/../common/modules.php";

$db = new class extends \MongoDB\Database {
    public object $users, $notificationOutbox;
    public array $keys = [];
    public function __construct() { $this->users = $this->notificationOutbox = $this; }
    public function find(array $query, array $opts): array
    {
        if (!$query["operator"] || $query["status"]['$ne'] !== "D" || $opts["projection"]["workspaceGroupId"] !== 1) {
            throw new \RuntimeException("Missing role filter or workspace projection");
        }
        return [["userId" => "child", "workspaceGroupId" => "g"], [], ["userId" => "owner", "workspaceGroupId" => " "]];
    }
    public function findOne(array $query): array
    {
        $this->keys[] = $query["_id"];
        return $query;
    }
};
$previous = getenv("OPERATOR_USER");
try {
    putenv("OPERATOR_USER=operator@example.org");
    $server = new Server();
    notifyRelease($server, $db, " ");
    notifyRelease($server, $db, "v2");
    if ($db->keys !== ["role:release-available:v2:owner"]) throw new \RuntimeException("Incorrect operator audience");
} finally {
    putenv($previous === false ? "OPERATOR_USER" : "OPERATOR_USER=" . $previous);
}
echo "PASS primary operator release audience\n";
