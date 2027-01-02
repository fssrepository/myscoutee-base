<?php
declare(strict_types=1);
namespace MyScoutee;

final class ChatDatabase extends \MongoDB\Database
{
    public object $chats, $chatAccess, $users, $userNotifications, $chatMessages, $deploymentConfigurations, $notificationOutbox;
    public object $notificationRuleConfigs, $integrationWebhookDeliveries;
    public object $integrationTokens, $accessPolicyDefinitions;
    public bool $failSession = false;
    public ?array $snapshot = null;
    public array $calls = [];
    public function __construct(private array $replies)
    {
        foreach (["chats", "chatAccess", "users", "userNotifications", "chatMessages", "deploymentConfigurations", "notificationOutbox"] as $name) {
            $this->$name = new class($this, $name) {
                public function __construct(private ChatDatabase $db, private string $name) {}
                public function __call(string $method, array $args): mixed
                {
                    return $this->db->reply($this->name . "." . $method, $args);
                }
            };
        }
    }

    public function getManager(): \MongoDB\Driver\Manager
    {
        if ($this->failSession) {
            throw new \MongoDB\Driver\Exception\ConnectionTimeoutException("session");
        }
        // Load-balanced sessions start without a handshake. Collections are all scripted below.
        return new \MongoDB\Driver\Manager("mongodb://%2Ftmp%2Fmock.sock/?loadBalanced=true&serverSelectionTimeoutMS=10");
    }

    public function reply(string $op, array $args): mixed
    {
        if ($op === "chatAccess.find" && count($args) === 1 && $this->snapshot !== null) {
            return $this->snapshot;
        }
        $session = array_pop($args)["session"] ?? null;
        if ($session instanceof \MongoDB\Driver\Session && !$session->isInTransaction()) {
            throw new \RuntimeException("Write outside transaction");
        }
        if (($session !== "mock" && !($session instanceof \MongoDB\Driver\Session)) || !$this->replies) {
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
