<?php
declare(strict_types=1);
namespace MyScoutee;

require __DIR__ . "/../../vendor/autoload.php";
require __DIR__ . "/../common/modules.php";

require __DIR__ . "/support/ChatRooms.php";

function unchangedEdit(): void
{
    $owner = ["userId" => "v", "name" => "Viewer"];
    $message = ["id" => "m", "chatId" => "room", "senderAvatar" => ["id" => "v"], "text" => "hello", "editedAtIso" => "then"];
    $ctx = snapshotContext($owner, "/activities/chats/room/messages?userId=%20v%20");
    $db = $ctx->db;
    $db->chats->rows = [["id" => "room", "ownerUserId" => "v"]];
    $db->users->rows = [$owner];
    $db->accessPolicyDefinitions->rows = [["permission" => "chat.message.edit", "resourceType" => "chat", "grants" => []]];
    $db->chatMessages->rows = [$message];
    $edit = fn($action, $key, $text) => writeMessage($ctx, $owner, " room ", ["text" => $text], $action, $key);
    $result = $edit("edit", " m ", " hello ");
    if ($result["text"] !== "hello" || $result["editedAtIso"] !== "then"
        || $db->chatMessages->queries !== [["chatId" => "room", "id" => "m"]]
        || $db->accessPolicyDefinitions->queries[0][2]['$lookup']["pipeline"][0]['$match']["resourceId"] !== "room") {
        throw new \RuntimeException("Unchanged message must keep its stored edit time");
    }
    foreach ([
        ["unknown", "m", "hello", [$message], 404], ["edit", " ", "hello", [$message], 400],
        ["edit", "m", " ", [$message], 400], ["edit", "m", "hello", [], 404],
        ["edit", "m", "hello", [["senderAvatar" => null] + $message], 403],
        ["edit", "m", "hello", [["senderAvatar" => ["id" => "other"]] + $message], 403],
        ["edit", "m", "hello", [["deletedAtIso" => "now"] + $message], 400],
    ] as [$action, $key, $text, $rows, $status]) {
        $db->chatMessages->rows = $rows;
        try {
            $edit($action, $key, $text);
            throw new \RuntimeException("Invalid edit accepted");
        } catch (Rejected $error) {
            if ($error->getCode() !== $status) throw $error;
        }
    }
    if ($db->chatMessages->writes || $db->chats->writes) throw new \RuntimeException("Unexpected write");
}
unchangedEdit();
echo "PASS unchanged edits require ownership and keep the original timestamp\n";

$identity = ["_id" => "key", "chatId" => "room"];
$blank = ['$in' => [null, ""]];
foreach ([
    [["editedAtIso" => "", "replyTo" => null], ["editedAtIso" => $blank, "deletedAtIso" => $blank]],
    [["editedAtIso" => "then", "deletedAtIso" => "now", "replyTo" => ["text" => " quote "]],
        ["editedAtIso" => "then", "deletedAtIso" => "now", "replyTo.text" => " quote "]],
] as [$extra, $expected]) {
    $rows = new class($identity + $expected) {
        public int $status;
        public function __construct(private array $expected) {}
        public function updateOne(array $condition, array $update): self
        {
            if ($condition !== $this->expected || $update !== ['$set' => ["text" => "updated"]]) {
                throw new \RuntimeException("Write must preserve room, version and original quote");
            }
            if ($this->status === 503) throw new \MongoDB\Driver\Exception\RuntimeException("write");
            return $this;
        }
        public function getMatchedCount(): int { return (int) ($this->status === 200); }
    };
    $message = $identity + $extra + ["text" => "old"];
    foreach ([409, 503, 200] as $status) {
        $rows->status = $status;
        try {
            $saved = saveMessageChange((object) ["chatMessages" => $rows], $message, ["text" => "updated"]);
            if ($status !== 200 || $saved["text"] !== "updated") throw new \RuntimeException("Unexpected change");
        } catch (Rejected $error) {
            if ($status === 200 || $error->getCode() !== $status) throw $error;
        }
    }
}

final class QuoteRows
{
    public function __construct(private ?array $source, private array $expected, private int $matched) {}

    public function findOne(array $filter, array $options): ?array
    {
        if ($filter !== ["chatId" => "room", "id" => "original"] || $options["projection"]["subjectUserId"] !== 1) {
            throw new \RuntimeException("Source was not scoped to the room");
        }
        return $this->source;
    }

    public function updateOne(array $filter, array $change): self
    {
        if ($filter !== ["_id" => "key", "replyTo.id" => "original", "replyTo.sender" => "", "replyTo.text" => ""]
            || $change != ['$set' => ["replyTo" => $this->expected]]) {
            throw new \RuntimeException("Unexpected quote update");
        }
        return $this;
    }

    public function getMatchedCount(): int { return $this->matched; }
}

$input = ["id" => " original ", "sender" => "forged", "text" => " excerpt ", "senderId" => "bad", "subjectUserId" => "bad"];
$message = ["_id" => "key", "chatId" => "room", "replyTo" => pendingReply($input)];
if (pendingReply(null) !== null || pendingReply(["id" => " "]) !== null
    || $message["replyTo"] !== ["id" => "original", "sender" => "", "text" => ""]) {
    throw new \RuntimeException("Pending reply must contain only the reference");
}
$regular = ["sender" => "Alex", "senderAvatar" => ["id" => "a"], "text" => "full"];
$notice = ["subjectUserId" => "b", "text" => "joined."];
$unavailable = ["id" => "original", "sender" => "Deleted user", "text" => "Message unavailable"];
foreach ([
    [$regular, ["id" => "original", "sender" => "Alex", "senderId" => "a", "text" => "excerpt"]],
    [$notice, ["id" => "original", "sender" => "System"] + $notice],
    [null, $unavailable],
    [$regular + ["deletedAtIso" => "now"], $unavailable],
] as [$source, $expected]) {
    foreach ([0, 1] as $matched) {
        $rows = new QuoteRows($source, $expected, $matched);
        if (finishReply($rows, $message, $input) != ($matched ? $expected : $unavailable)) {
            throw new \RuntimeException("Quote must respect concurrent redactions");
        }
    }
}

$database = new class extends \MongoDB\Database {
    public object $chats, $chatMessages;
    public function __construct()
    {
        $this->chats = $this->chatMessages = new class {
            public array $writes = [];
            public function distinct(string $field, array $filter): array
            {
                if (count($filter['$or']) !== 4) throw new \RuntimeException("Missing room lookup fields");
                return $field === "id" ? [" room ", "", null] : ["room", "empty"];
            }
            public function findOne(array $filter, array $options): ?array
            {
                if ($options["sort"] !== ["sentAtIso" => -1, "id" => -1]) throw new \RuntimeException("Wrong preview order");
                return $filter["chatId"] === "room"
                    ? ["id" => "m", "text" => "next", "senderAvatar" => ["id" => " p "], "sentAtIso" => "later"] : null;
            }
            public function find(array $query, array $options): array
            {
                return isset($query["senderAvatar.id"]) ? [["_id" => "key", "chatId" => "room", "id" => "original"]] : [];
            }
            public function updateOne(array $key, array $change): self { $this->writes[] = [$key, $change]; return $this; }
            public function getMatchedCount(): int { return 1; }
            public function updateMany(array $key, array $change): void { $this->writes[] = [$key, $change]; }
        };
    }
};
purgeChats($database, " ", 0);
purgeChats($database, " a ", 0);
$writes = $database->chatMessages->writes;
if ($writes[0][1]['$set']["previousText"] !== [] || $writes[0][1]['$set']["messageAttachmentKeys"] !== []
    || count($writes) !== 10) throw new \RuntimeException("Purge must erase history and process each room once");
foreach (["room", "empty"] as $i => $id) {
    $expected = ["lastMessageId" => $i ? "" : "m", "lastMessage" => $i ? "" : "next",
        "lastSubjectUserId" => null, "lastSenderId" => $i ? "" : "p"];
    if ($writes[6 + 2 * $i] !== [["id" => $id, "archivedAtIso" => null], ['$set' => $expected]]
        || $writes[7 + 2 * $i] !== [
            ["id" => $id, "archivedAtIso" => ['$ne' => null], '$or' => [["lastSenderId" => "a"], ["lastSubjectUserId" => "a"]]],
            ['$set' => ["lastMessage" => "Message unavailable", "lastSenderId" => ""], '$unset' => ["lastSubjectUserId" => ""]],
        ]) throw new \RuntimeException("Only live previews may be refreshed after purge");
}
if (empty($writes[0][1]['$set']["deletedAtIso"]) || $writes[1] !== [
    ["chatId" => "room", "replyTo.id" => "original"],
    ['$set' => ["replyTo.sender" => "Deleted user", "replyTo.text" => "Message unavailable"],
        '$unset' => ["replyTo.senderId" => "", "replyTo.subjectUserId" => ""]],
]) {
    throw new \RuntimeException("Purge must hide the source before removing the quoted text and identifiers");
}
$rows = $database->chatMessages;
$rows->writes = [];
saveMessageChange($database, $identity + ["id" => "original"], ["deletedAtIso" => "now"]);
if ($rows->writes[0][1]['$set'] !== ["deletedAtIso" => "now", "readBy" => [], "messageReadByUserIds" => [],
    "reactions" => [], "messageReactionUserIds" => []] || $rows->writes[1] !== $writes[1] || $rows->writes[2] !== [
        ["id" => "room", "archivedAtIso" => ['$ne' => null], "lastMessageId" => "original"],
        ['$set' => ["lastMessage" => "Message unavailable", "lastSenderId" => ""], '$unset' => ["lastSubjectUserId" => ""]],
    ]) {
    throw new \RuntimeException("Deleting an individual message must clear reactions, receipts and quotes");
}
