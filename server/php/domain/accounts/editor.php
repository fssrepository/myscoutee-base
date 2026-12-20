<?php
declare(strict_types=1);
namespace MyScoutee;
use MongoDB\Operation\FindOneAndUpdate;
use MongoDB\Driver\Exception\BulkWriteException;
use Workerman\Protocols\Http\Response;

function editProfile(Context $ctx, array $user, string $id): void
{
    if ($id === "" || $user["userId"] !== $id) {
        reject(403);
    }
    if (!$ctx->demo) {
        requirePermission($ctx->db, "user.profile.edit", $id, $id, $id);
    }
}
function profilePartition(array $user, ?string $key): ?string
{
    if ($key) {
        return $key;
    }
    if ($stored = text($user, "partitionKey")) {
        return $stored;
    }
    foreach ($user["images"] ?? [] as $img) {
        if (is_string($img) && str_contains($img, "randomuser.me/")) {
            return "country:hu";
        }
    }
    return null;
}
function pendingLocation(Context $ctx, array $user): array
{
    $q = $ctx->query;
    if (($q["latitude"] ?? "") === "" && ($q["longitude"] ?? "") === "") {
        return $user;
    }
    $p = point($q);
    if (!$p) {
        reject(400);
    }
    editProfile($ctx, $user, $user["userId"]);
    $parent = text($user, "accountUserId");
    $account = $parent ? $ctx->db->users->findOne(["userId" => $parent]) : $user;
    if (!$account) {
        reject(404);
    }
    $key = partitions($ctx->db, [$p])[json_encode($p)] ?? null;
    if (regionGate() && !$key) {
        if (isset($account["locationCoordinates"])) {
            return $user;
        }
        reject(403);
    }
    foreach ($parent ? [$account, $user] : [$user] as $target) {
        $fields = [
            "locationCoordinates" => ["longitude" => $p[0], "latitude" => $p[1]],
            "partitionKey" => profilePartition($target, $key),
        ];
        $ctx->db->users->updateOne(["userId" => $target["userId"]], ['$set' => $fields]);
    }
    return $fields + $user;
}
function profileChanges(Context $ctx, array $user, array $data): array
{
    $requested = text($data, "profileStatus");
    $prior = text($user, "previousProfileStatus");
    if ($requested === "deleted") {
        $prior = text($data, "previousProfileStatus") ?: statusOf($user);
    } elseif (text($user, "status") === "D") {
        $prior = "";
    }
    $status =
        [
            "public" => "A",
            "onboarding" => "A",
            "inactive" => "I",
            "friends only" => "F",
            "host only" => "H",
            "deleted" => "D",
            "blocked" => "B",
        ][$requested] ?? (text($user, "status") ?: "A");
    $profileStatus = statusOf(["status" => $status, "profileStatus" => $requested]);
    $deleted = null;
    if ($profileStatus === "deleted" || $profileStatus === "onboarding") {
        $deleted =
            text($data, "deletedAtIso") ?:
            text($user, "deletedAtIso") ?:
            ($profileStatus === "onboarding"
                ? now()
                : null);
    }
    $fields = [
        "status" => $status,
        "profileStatus" => $profileStatus,
        "deletedAtIso" => $deleted,
        "previousProfileStatus" => $prior,
        "accountPurgePendingCounterTracked" => $deleted !== null,
        "operator" => $user["operator"],
    ];
    foreach (["name", "city", "initials", "gender", "headline", "about"] as $field) {
        if (in_array($field, ["headline", "about"], true) && !isset($data[$field])) {
            continue;
        }
        $fields[$field] = is_string($data[$field] ?? null) ? $data[$field] : "";
    }
    $fields["images"] = [];
    if (is_array($data["images"] ?? null)) {
        foreach ($data["images"] as $img) {
            if (is_string($img) && trim($img) !== "") {
                $fields["images"][] = trim($img);
            }
        }
    }
    $email = strtolower(text($user, "email"));
    if ($email !== "" && !isset($user["workspaceGroupId"])) {
        if (
            $ctx->db->users->findOne(
                ["email" => $email, "userId" => ['$ne' => $user["userId"]]],
                ["projection" => ["_id" => 1]],
            )
        ) {
            reject(409);
        }
        $fields["email"] = $email;
    }
    $fields["locationCoordinates"] = $key = null;
    if (isset($data["locationCoordinates"])) {
        $loc = $data["locationCoordinates"];
        if (
            !is_array($loc) ||
            is_string($loc["latitude"] ?? null) ||
            is_string($loc["longitude"] ?? null) ||
            !($p = point($loc))
        ) {
            reject(400);
        }
        $key = partitions($ctx->db, [$p])[json_encode($p)] ?? null;
        if (
            regionGate() &&
            !$key &&
            !(text($user, "partitionKey") && point($user["locationCoordinates"] ?? null) === $p)
        ) {
            reject(403);
        }
        $fields["locationCoordinates"] = ["longitude" => $p[0], "latitude" => $p[1]];
    }
    $fields["partitionKey"] = profilePartition($user, $key);
    return $fields;
}
function saveProfile(Context $ctx): Response
{
    $user = identify($ctx);
    $data = $ctx->body();
    if (str_ends_with($ctx->request->path(), "-ext")) {
        $data = $data["profile"] ?? null;
    }
    $id = is_array($data) ? text($data, "id") : "";
    if ($id === "") {
        return new Response(200, HEADERS);
    }
    editProfile($ctx, $user, $id);
    $fields = profileChanges($ctx, $user, $data);
    try {
        $stored = $ctx->db->users->findOneAndUpdate(
            ["userId" => $id],
            ['$set' => $fields],
            ["returnDocument" => FindOneAndUpdate::RETURN_DOCUMENT_AFTER],
        );
    } catch (BulkWriteException $error) {
        if ($error->getCode() === 11000) {
            reject(409);
        }
        throw $error;
    }
    if (!$stored) {
        reject(404);
    }
    $delta =
        (int) $fields["accountPurgePendingCounterTracked"] -
        (int) ($user["accountPurgePendingCounterTracked"] ?? false);
    if ($delta) {
        adjustPending($ctx->db, $delta, now());
    }
    $stored["admin"] = false;
    $view = profile($stored);
    unset($view["counterOverrides"]);
    return json($view);
}
function editor(Server $app): void
{
    $app->route("GET", "/auth/me/profile-ext", function (Context $ctx) {
        $view = profile(pendingLocation($ctx, identify($ctx)));
        unset($view["counterOverrides"]);
        return json(["profileExt" => ["profile" => $view], "counterOverrides" => $view["activities"]], 200, [
            "Cache-Control" => "no-store",
        ]);
    });
    $app->route("PATCH", "/auth/me/profile", function (Context $ctx) {
        $user = identify($ctx);
        $data = $ctx->body();
        $id = text($data, "id");
        $mode = $data["interfaceMode"] ?? null;
        if (!$id || !in_array($mode, ["lite", "advanced"], true)) {
            reject(400);
        }
        editProfile($ctx, $user, $id);
        $ctx->db->users->updateOne(["userId" => $id], ['$set' => ["interfaceMode" => $mode]]);
        return new Response(200, HEADERS);
    });
    $app->route("POST", "/auth/me/profile", saveProfile(...));
    $app->route("POST", "/auth/me/profile-ext", saveProfile(...));
}
