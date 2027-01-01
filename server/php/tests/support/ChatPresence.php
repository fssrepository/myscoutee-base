<?php
declare(strict_types=1);
namespace MyScoutee;

trait ChatPresence
{
    public array $presence = [], $sockets = [];
    public bool $failQueue = false, $failExec = false, $inTransaction = false;
    private array $results = [];

    public function time(): array { return ["1000", "0"]; }

    public function multi(int $value = \Redis::MULTI): \Redis
    {
        if ($this->inTransaction || $value !== \Redis::MULTI) throw new \RuntimeException("Invalid transaction");
        $this->inTransaction = true;
        $this->results = [];
        return $this;
    }

    public function zRemRangeByScore(string $key, string $start, string $end): \Redis
    {
        if ($this->failQueue) throw new \RedisException("queue failed");
        if (!$this->inTransaction || $start !== "-inf" || $end !== "1000") throw new \RuntimeException("Invalid cutoff");
        $this->results[] = 0;
        return $this;
    }

    public function zAdd(string $key, array|float $score_or_options, mixed ...$more_scores_and_mems): \Redis
    {
        if ($score_or_options !== 1090.0) throw new \RuntimeException("Invalid presence score");
        $entry = $more_scores_and_mems[0];
        $this->sockets[$entry] = true;
        $this->presence[] = [$key, "join", substr($entry, 0, -37), substr($entry, -36)];
        $this->results[] = 1;
        return $this;
    }

    public function expire(string $key, int $timeout, ?string $mode = null): \Redis
    {
        if ($timeout !== 100) throw new \RuntimeException("Invalid presence expiry");
        $this->results[] = true;
        return $this;
    }

    public function zRem(mixed $key, mixed $member, mixed ...$other_members): int
    {
        unset($this->sockets[$member]);
        $this->presence[] = [$key, "leave", substr($member, 0, -37), substr($member, -36)];
        return 1;
    }

    public function zRange(string $key, int|string $start, int|string $end, array|bool|null $options = null): \Redis
    {
        if ($start !== 0 || $end !== -1) throw new \RuntimeException("Incomplete presence lookup");
        $this->results[] = array_keys($this->sockets);
        return $this;
    }

    public function discard(): bool { $this->inTransaction = false; return true; }

    public function exec(): array|false
    {
        $this->inTransaction = false;
        return $this->failExec ? false : $this->results;
    }
}
