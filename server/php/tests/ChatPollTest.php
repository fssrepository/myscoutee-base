<?php
declare(strict_types=1);
namespace MyScoutee;

require __DIR__ . "/../../vendor/autoload.php";
require __DIR__ . "/../common/modules.php";

$poll = fn($yes, $no) => ["id" => "vote", "type" => "poll", "title" => "Choose",
    "description" => json_encode(["options" => [null, ["id" => "yes", "votes" => $yes],
        ["id" => "no", "votes" => $no], ["id" => "maybe"]]], JSON_THROW_ON_ERROR)];
$a = ["userId" => "a", "name" => "Alex"];
$b = ["userId" => "b"];
$c = ["userId" => "c"];
$image = ["id" => "other", "type" => "image"];
$old = $poll([$a, $c], [$b]);
$stored = [$image, ["id" => "second"] + $old, $old];
$submitted = ["title" => "Replaced"] + $poll([$b, ["userId" => "forged"]], []);
$next = mergePollVotes($stored, [$image, $submitted], "b");
if (removePollVotes($old, fn($uid) => $uid === "a") !== $poll([$c], [$b])
    || $next !== [$image, $stored[1], $poll([$a, $c, $b], [])]
    || pollVoters([$next[2]]) !== ["a", "c", "b"] || pollVoters($next) !== ["a", "c", "b"]
    || mergePollVotes($next, [$poll([], [])], "b")[2] !== $poll([$a, $c], [])
    || $stored[2] !== $poll([$a, $c], [$b]) || mergePollVotes($stored, [$image], "b") !== [$image]
    || mergePollVotes([], [$submitted], "b") !== [$submitted]) {
    throw new \RuntimeException("Vote must preserve hidden voters and unrelated attachments");
}
if (pollVoters([null, $image, "invalid"]) !== [] || pollVoters([]) !== []) {
    throw new \RuntimeException("Non-poll attachments must not add voter ids");
}
foreach (['{', 'null', '{}', '{"options":{}}', '{"options":[1,[],{"votes":[null,{}]}]}'] as $raw) {
    $item = ["id" => "vote", "type" => "poll", "description" => $raw];
    if (pollVoters([$item]) || removePollVotes($item, fn($id) => $id === "x") !== $item
        || mergePollVotes([$item], [$item], "x") !== [$item]) {
        throw new \RuntimeException("Unchanged poll data was rewritten");
    }
}
