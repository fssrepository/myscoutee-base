<?php
declare(strict_types=1);
namespace MyScoutee;

// Decode objects as objects so unrelated poll metadata, including {}, survives an edit.
function pollOptions(array $item, callable $visit): array
{
    if (strtolower(text($item, "type")) !== "poll") {
        return $item;
    }
    $poll = json_decode(text($item, "description"));
    if (!is_array($poll->options ?? null)) {
        return $item;
    }
    $changed = false;
    foreach ($poll->options as $option) {
        if (!is_object($option)) {
            continue;
        }
        $votes = is_array($option->votes ?? null) ? $option->votes : [];
        $updated = $visit($votes, text((array) $option, "id"));
        if ($updated !== null) {
            $option->votes = $updated;
            $changed = true;
        }
    }
    if ($changed) {
        $item["description"] = json_encode($poll, JSON_THROW_ON_ERROR | JSON_UNESCAPED_UNICODE);
    }
    return $item;
}

function pollVoters(array $items, bool $forIndex = false): array
{
    $ids = [];
    foreach ($items as $item) {
        if (is_array($item)) {
            pollOptions($item, static function (array $votes) use (&$ids, $forIndex): void {
                foreach ($votes as $vote) {
                    $row = (array) $vote;
                    $id = $forIndex && is_int($row["userId"] ?? null) ? (string) $row["userId"] : text($row, "userId");
                    if ($id !== "") {
                        $ids[$id] = $id;
                    }
                }
            });
        }
    }
    return array_values($ids);
}

function mapPollVotes(array $item, ?callable $hidden, ?callable $profile): array
{
    return pollOptions($item, static function (array $votes) use ($hidden, $profile): ?array {
        $kept = [];
        $changed = false;
        foreach ($votes as $vote) {
            $id = text((array) $vote, "userId");
            if ($hidden && $hidden($id)) {
                continue;
            }
            if ($id !== "" && $profile && ($fields = $profile($id))) {
                foreach ($fields as $key => $value) {
                    $vote->$key = $value;
                }
                $changed = true;
            }
            $kept[] = $vote;
        }
        return $changed || count($kept) !== count($votes) ? $kept : null;
    });
}

function removePollVotes(array $item, callable $hidden): array
{
    return mapPollVotes($item, $hidden, null);
}

function updatePollVote(array $stored, array $submitted, string $actor): array
{
    $choice = $selected = null;
    pollOptions($submitted, static function (array $votes, string $id) use ($actor, &$choice, &$selected): void {
        foreach ($votes as $vote) {
            if (text((array) $vote, "userId") === $actor) {
                $choice = $id;
                $selected = $vote;
            }
        }
    });
    return pollOptions($stored, static function (array $votes, string $id) use ($actor, $choice, $selected): ?array {
        $others = array_values(array_filter($votes, fn($v) => text((array) $v, "userId") !== $actor));
        if ($choice !== "" && $choice === $id) {
            $others[] = $selected;
            return $others;
        }
        return count($others) === count($votes) ? null : $others;
    });
}

function mergePollVotes(array $stored, array $submitted, string $actor): array
{
    $matched = false;
    foreach ($submitted as $poll) {
        if (($poll["type"] ?? "") !== "poll") {
            continue;
        }
        foreach ($stored as $i => $item) {
            if (($item["type"] ?? "") === "poll" && text($item, "id") === text($poll, "id")) {
                $stored[$i] = updatePollVote($item, $poll, $actor);
                $matched = true;
                break;
            }
        }
    }
    return $matched ? $stored : $submitted;
}
