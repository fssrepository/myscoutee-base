<?php
declare(strict_types=1);
namespace MyScoutee;

require __DIR__ . "/../../vendor/autoload.php";
require __DIR__ . "/../common/modules.php";
require __DIR__ . "/support/ChatRooms.php";

$db = new class extends \MongoDB\Database {
    public object $integrationTokens, $users, $chats;
    public function __construct()
    {
        $this->integrationTokens = new class {
            public mixed $scope;
            public function findOneAndUpdate(array $filter, array $update, array $options): array
            {
                $this->scope = $filter["scope"];
                return ["_id" => "key", "ownerUserId" => "owner"];
            }
        };
        $this->users = new class {
            public ?array $row = ["userId" => "owner", "hostTier" => "Admin", "email" => "Admin@example.test",
                "activities" => ["chat" => ["all" => 9], "adminJobs" => 3]];
            public function findOne(array $filter): ?array
            {
                if ($filter !== ["userId" => "owner"]) {
                    throw new \RuntimeException("Wrong profile");
                }
                return $this->row;
            }
        };
        $this->chats = new class {
            public int $reads = 0;
            public bool $failed = false;
            public ?array $row = ["dateIso" => "recent"];
            public function findOne(array $filter, array $options): ?array
            {
                $this->reads++;
                if ($filter !== ["ownerUserId" => "owner", "unread" => ['$gt' => 0], "lastSenderId" => ['$ne' => "owner"]]
                    || $options !== ["projection" => ["dateIso" => 1], "sort" => ["dateIso" => -1]]) {
                    throw new \RuntimeException("Unexpected unread query");
                }
                if ($this->failed) {
                    throw new \MongoDB\Driver\Exception\RuntimeException("offline");
                }
                return $this->row;
            }
        };
    }
};
$admin = "/admin-client/v1/overview";
$role = "/integrations/v1/query/admin/overview";
$base = snapshotContext([], $admin, null, $db);
clients($base->server);
catalog($base)->setSettings(["adminAccessEnabled" => true, "adminEmails" => ["admin@example.test"]]);
$get = function (string $path, int $status = 200, string $authorization = "Bearer msc_fixture") use ($base): array {
    $request = new \Workerman\Protocols\Http\Request(
        "GET $path HTTP/1.1\r\nHost: local\r\nAuthorization: $authorization\r\n" .
        "X-MyScoutee-Client-Id: aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee\r\n\r\n"
    );
    $ctx = new Context($base->server, $request, $base->connection);
    if ($status !== 200) {
        expectRoomStatus($status, fn() => readRoom($ctx, $path));
        return [];
    }
    return readRoom($ctx, $path);
};

if ($get($admin) !== ["attention" => ["unreadMessages" => 9, "unreadVersion" => "recent", "failedJobs" => 3]]
    || $db->integrationTokens->scope !== "admin-client") {
    throw new \RuntimeException("Wrong admin scope or counts");
}
$user = &$db->users->row;
$user["integrationAccess"] = ["clients" => ["key" => "READ"]];
$user["activities"] = ["chat" => ["all" => -2], "adminJobs" => true];
$db->chats->row = null;
if ($get($role) !== ["attention" => ["unreadMessages" => 0, "unreadVersion" => "", "failedJobs" => 0]]
    || $db->integrationTokens->scope !== ['$in' => [null, "", "integration"]]) {
    throw new \RuntimeException("Wrong integration scope or counts");
}
$db->chats->row = ["dateIso" => 42];
$get($role, 503);
$db->chats->failed = true;
$get($admin, 503);
echo "PASS admin and role overview including unavailable or invalid chat dates\n";

$reads = $db->chats->reads;
foreach (["", "Bearer mca_fixture", "Bearer invalid"] as $auth) {
    $get($admin, 401, $auth);
}
unset($user["integrationAccess"]);
$get($role, 403);
foreach ([42, [1], ["mcp" => false], ["clients" => false], ["clients" => [1]],
    ["clients" => ["key" => 1]], ["clients" => ["key" => "blocked"]]] as $access) {
    $user["integrationAccess"] = $access;
    $get($admin, 403);
}
$user["integrationAccess"] = ["clients" => ["key" => "full"]];
foreach ([["accountUserId" => "parent"], ["workspaceGroupId" => "group"], ["hostTier" => "member", "admin" => true]] as $fields) {
    $before = $user;
    $user = $fields + $user;
    $get($role, 403);
    $user = $before;
}
$user["status"] = "B";
$get($admin, 403);
$get($role, 401);
$user = null;
$get($admin, 403);
$get($role, 401);
if ($db->chats->reads !== $reads) {
    throw new \RuntimeException("Denied request read chat data");
}
echo "PASS denied tokens never read chats\n";
