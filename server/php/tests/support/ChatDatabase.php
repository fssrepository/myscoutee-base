<?php
declare(strict_types=1);
namespace MyScoutee;

final class ChatDatabase extends \MongoDB\Database
{
    public object $chats, $chatAccess, $users, $userNotifications, $chatMessages;
    public array $calls = [];
    public function __construct(private array $replies)
    {
        foreach (["chats", "chatAccess", "users", "userNotifications", "chatMessages"] as $name) {
            $this->$name = new class($this, $name) {
                public function __construct(private ChatDatabase $db, private string $name) {}
                public function __call(string $method, array $args): mixed
                {
                    return $this->db->reply($this->name . "." . $method, $args);
                }
            };
        }
    }

    public function reply(string $op, array $args): mixed
    {
        if (array_pop($args)["session"] !== "mock" || !$this->replies) {
            throw new \RuntimeException("Unexpected operation $op");
        }
        $this->calls[] = [$op, ...$args];
        $reply = array_shift($this->replies);
        if ($reply instanceof \Throwable) {
            throw $reply;
        }
        return $reply;
    }
}
