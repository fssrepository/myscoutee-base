<?php
declare(strict_types=1);
namespace MyScoutee;

require __DIR__ . "/../../vendor/autoload.php";
require __DIR__ . "/../common/modules.php";

require __DIR__ . "/support/ChatDatabase.php";
require __DIR__ . "/support/ChatRooms.php";

$poll = fn($yes, $no) => ["id" => "vote", "type" => "poll", "title" => "Choose",
    "description" => json_encode(["options" => [null, ["id" => "yes", "votes" => $yes],
        ["id" => "no", "votes" => $no], ["id" => "maybe"]]], JSON_THROW_ON_ERROR)];
$a = ["userId" => "a", "name" => "Alex"];
$b = ["userId" => "b"];
$c = ["userId" => "c"];
$image = ["id" => "other", "type" => "image"];
$db = new ChatDatabase([]);
$db->users = $profiles = new SnapshotRows();
$profiles->rows = [
    ["userId" => "a", "name" => " 🌍 Alex Smith ", "gender" => " Female ", "images" => [null, " photo "]],
    ["userId" => "b", "gender" => "system", "initials" => "SYS"], ["userId" => "c", "name" => "Carol"],
    ["userId" => "d", "status" => "d"], ["userId" => "e", "profileStatus" => "DELETED"],
];
$original = $poll([["userId" => "a", "name" => "Fake", "imageUrl" => "fake"], $b, $c],
    array_map(fn($id) => ["userId" => $id, "name" => "private"], ["d", "e", "f"]));
[$saved] = preparePolls($db, [$original]);
$options = json_decode($saved["description"], true)["options"];
if ($profiles->queries !== [["userId" => ['$in' => ["a", "b", "c", "d", "e", "f"]]]]
    || $options[1]["votes"] != [
        ["userId" => "a", "name" => "🌍 Alex Smith", "initials" => "🌍S", "gender" => "woman", "imageUrl" => "photo"],
        ["userId" => "b", "name" => "b", "initials" => "SYS", "gender" => "system", "imageUrl" => ""],
        ["userId" => "c", "name" => "Carol", "initials" => "CA", "gender" => "man", "imageUrl" => ""],
    ]) {
    throw new \RuntimeException("Vote identities must come from the selected profiles");
}
$view = pollView($original, array_column($profiles->rows, null, "userId"), fn($id) => $id === "a");
$shown = json_decode($view["description"], true)["options"];
if ($shown[1]["votes"] !== [$b, $c] || $shown[2] !== $options[2] || $shown[2]["votes"] != array_map(
    fn($id) => ["userId" => $id, "name" => "Deleted user", "initials" => "DU", "gender" => "deleted", "imageUrl" => ""],
    ["d", "e", "f"])) {
    throw new \RuntimeException("Blocked or deleted names exposed");
}
$profiles->failed = true;
if (preparePolls($db, [$image, null]) !== [$image, null]) {
    throw new \RuntimeException("Unrelated items changed");
}
try {
    preparePolls($db, [$original]);
    throw new \RuntimeException("Profile lookup failure ignored");
} catch (\MongoDB\Driver\Exception\RuntimeException $error) {
    if ($error->getMessage() !== "read") throw $error;
}

$old = $poll([$a, $c], [$b]);
$stored = [$image, ["id" => "second"] + $old, $old];
$submitted = ["title" => "Replaced"] + $poll([$b, ["userId" => "forged"]], []);
$next = mergePollVotes($stored, [$image, $submitted], "b");
foreach (["{}", "{", "null"] as $description) {
    $empty = ["description" => $description] + $submitted;
    if (mergePollVotes($next, [$empty], "b")[2] !== $poll([$a, $c], [])) {
        throw new \RuntimeException("No submitted choice should remove only the actor's vote");
    }
}
$escaped = $old;
$escaped["description"] = str_replace('"a"', '"\u0061"', $old["description"]);
if (removePollVotes($old, fn($uid) => $uid === "a") !== $poll([$c], [$b])
    || removePollVotes($escaped, fn($uid) => $uid === "a") !== $poll([$c], [$b])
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
