<?php
declare(strict_types=1);
namespace MyScoutee;

require __DIR__ . "/../../vendor/autoload.php";
require __DIR__ . "/../common/modules.php";

foreach ([
    ["sender", "viewer", "6:senderviewer"], ["a", "bc", "1:abc"], ["ab", "c", "2:abc"],
    ["Éva", "Őrs", "3:ÉvaŐrs"], ["😀", "\u{E000}", "2:😀\u{E000}"], ["a😀", "b", "3:a😀b"],
] as [$a, $b, $key]) {
    foreach ([[$a, $b], [$b, $a]] as $pair) {
        if (contactPair($pair) !== [[$a, $b], $key]) throw new \RuntimeException("Pair ordering or UTF-16 length");
    }
}

function expectDecisionFailure(int $code, ?array $row, string $action, ?int $version = 3, string $group = "", string $message = ""): void
{
    try {
        accessDecision($row, "me", compact("action", "message", "version"), $group);
    } catch (Rejected $error) {
        if ($error->getCode() === $code) {
            return;
        }
        throw $error;
    }
    throw new \RuntimeException("Expected $code for $action");
}

foreach ([str_repeat("á", 160), str_repeat("🌍", 80)] as $message) {
    $request = accessDecision(null, "me", ["action" => " request ", "message" => " $message "], "");
    if ($request["status"] !== "pending" || $request["requestedBy"] !== "me"
        || $request["message"] !== $message || !$request["requestedAtIso"]) {
        throw new \RuntimeException("Incorrect request");
    }
    expectDecisionFailure(400, null, "request", message: $message . "a");
}
foreach (["rejected", "archived", "pending", "approved"] as $status) {
    $draft = accessDecision(["status" => $status], "me", ["action" => "request"], "");
    if (isset($draft["message"]) || ($draft === null) !== in_array($status, ["pending", "approved"], true)) {
        throw new \RuntimeException("Unexpected repeat request for $status");
    }
}
echo "PASS request length and retries\n";

$pending = ["status" => "pending", "requestedBy" => "peer", "version" => 3, "message" => "Hello", "requestedAtIso" => "earlier"];
foreach (["approve" => "approved", "reject" => "rejected"] as $action => $status) {
    $command = ["action" => $action, "version" => 3];
    $row = $pending + ["groupChatId" => "room"];
    $decision = accessDecision($row, "me", $command, "room");
    if (empty($decision["decidedAtIso"]) || $decision !== ["status" => $status, "decidedAtIso" => $decision["decidedAtIso"]] + $row
        || accessDecision($decision, "me", $command, "room") !== null) {
        throw new \RuntimeException("Unexpected decision for $action");
    }
}
$event = $pending + ["eventId" => "event"];
expectDecisionFailure(400, $event, "request", group: "room");
expectDecisionFailure(409, $event, "approve");
expectDecisionFailure(400, null, "invalid");
expectDecisionFailure(403, null, "approve");
expectDecisionFailure(403, ["requestedBy" => "me"] + $pending, "reject");
expectDecisionFailure(403, $pending, "approve", group: "room");
expectDecisionFailure(409, ["status" => "archived"] + $pending, "approve");
expectDecisionFailure(409, ["version" => null] + $pending, "approve");
expectDecisionFailure(409, $pending, "approve", null);
expectDecisionFailure(409, $pending, "approve", 2);
echo "PASS decision ownership, group, version and duplicate checks\n";
