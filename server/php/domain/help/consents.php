<?php
declare(strict_types=1);
namespace MyScoutee;
use MongoDB\BSON\ObjectId;
use Workerman\Protocols\Http\Response;

function consent(Context $ctx): Response
{
    $actor = identify($ctx);
    $save = $ctx->request->method() === "POST";
    $data = $save ? $ctx->body() : $ctx->query;
    $uid = text($data, "userId");
    $rid = text($data, "revisionId");
    if (!$uid || !$rid) {
        reject(400);
    }
    if ($uid !== $actor["userId"]) {
        reject(403);
    }
    if (!$save) {
        integer($data["revisionVersion"] ?? null, 1);
    }
    if ($save && !$ctx->demo) {
        requirePermission($ctx->db, "privacy.consent.submit", $uid, $uid, $uid);
    }
    $rows = $ctx->db->privacyConsents;
    $match = ["userId" => $uid, "revisionId" => $rid];
    $row = $rows->findOne($match);
    if ($save) {
        $revision = $ctx->db->helpCenterRevisions->findOne(
            ["_id" => $rid, "documentType" => "privacy"],
            ["projection" => ["version" => 1, "sections.id" => 1, "sections.optional" => 1]],
        );
        if (!$revision) {
            reject(404);
        }
        $allowed = array_column(
            array_filter($revision["sections"] ?? [], fn($s) => ($s["optional"] ?? false) === true),
            "id",
        );
        $ids = $data["approvedOptionalSectionIds"] ?? [];
        if (!is_array($ids) || count(array_filter($ids, "is_string")) !== count($ids)) {
            reject(400);
        }
        $ids = array_values(array_unique(array_intersect(array_map("trim", $ids), $allowed)));
        sort($ids, SORT_STRING);
        $ts = now();
        $version = max(1, $revision["version"] ?? 0);
        $accepted = ($row["revisionVersion"] ?? 0) >= $version ? $row["acceptedAtIso"] ?? null : null;
        $row = $match + [
            "_id" => $row["_id"] ?? new ObjectId(),
            "revisionVersion" => $version,
            "approvedOptionalSectionIds" => $ids,
            "acceptedAtIso" => $accepted ?: $ts,
            "updatedAtIso" => $ts,
            "source" => text($data, "source") === "entry" ? "entry" : "settings",
        ];
        $rows->replaceOne(["_id" => $row["_id"]], $row, ["upsert" => true]);
    } elseif (!$row) {
        $row = $rows->findOne(["userId" => $uid], ["sort" => ["updatedAtIso" => -1]]);
    }
    if (!$row) {
        return new Response(200, HEADERS);
    }
    $row["id"] = (string) $row["_id"];
    unset($row["_id"]);
    $row["revisionVersion"] = max(1, $row["revisionVersion"] ?? 0);
    $row["source"] = text($row, "source") === "entry" ? "entry" : "settings";
    $ids = array_unique($row["approvedOptionalSectionIds"] ?? []);
    sort($ids, SORT_STRING);
    $row["approvedOptionalSectionIds"] = $ids;
    return json($row);
}
function consents(Server $app): void
{
    foreach (["GET", "POST"] as $method) {
        $app->route($method, "/privacy/consents", consent(...));
    }
}
