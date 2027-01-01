<?php
declare(strict_types=1);
namespace MyScoutee;

require __DIR__ . "/../../vendor/autoload.php";
require __DIR__ . "/../common/modules.php";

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
            public function find(array $query, array $options): array
            {
                return isset($query["senderAvatar.id"]) ? [["_id" => "key", "chatId" => "room", "id" => "original"]] : [];
            }
            public function updateOne(array $key, array $change): void { $this->writes[] = [$key, $change]; }
            public function updateMany(array $key, array $change): void { $this->writes[] = [$key, $change]; }
        };
    }
};
purgeChats($database, "a", 0);
$writes = $database->chatMessages->writes;
if (empty($writes[0][1]['$set']["deletedAtIso"]) || $writes[1] !== [
    ["chatId" => "room", "replyTo.id" => "original"],
    ['$set' => ["replyTo.sender" => "Deleted user", "replyTo.text" => "Message unavailable"],
        '$unset' => ["replyTo.senderId" => "", "replyTo.subjectUserId" => ""]],
]) {
    throw new \RuntimeException("Purge must hide the source before removing the quoted text and identifiers");
}
