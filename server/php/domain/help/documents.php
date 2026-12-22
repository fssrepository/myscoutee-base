<?php
declare(strict_types=1);
namespace MyScoutee;
const LANGUAGES = ["en" => "English", "hu" => "Magyar"];
const ICONS = ["terms" => "rule", "privacy" => "policy", "explanation" => "tips_and_updates", "help" => "help_outline"];

function language(Context $ctx, ?string $accept = null): string
{
    foreach ([text($ctx->query, "lang"), ...explode(",", $accept ?? $ctx->request->header("accept-language", ""))] as $v) {
        $lang = strtolower(strtok(trim($v), ";-") ?: "");
        if (isset(LANGUAGES[$lang])) {
            return $lang;
        }
    }
    return "en";
}
function section(array $s, string $kind): array
{
    $wide =
        "affinity-network activity-event-entry activity-event-actions activity-event-hosting activity-chat-message-window contacts-list contacts-card contacts-private-methods assets-entry assets-card assets-editor assets-requests assets-scope event-editor-main event-editor-subevents";
    $span = match (strtolower(text($s, "panelSpan"))) {
        "span-1", "compact", "single", "one", "1" => "span-1",
        "span-2", "wide", "double", "two", "2" => "span-2",
        "span-3", "full", "row", "all", "3" => "span-3",
        default => in_array(text($s, "id"), explode(" ", $wide), true) ? "span-2" : "span-1",
    };
    $urls = [];
    foreach ($s["imageUrls"] ?? [] as $url) {
        $v = trim($url);
        if ($v !== "" && !in_array($v, $urls, true)) {
            $urls[] = $v;
        }
        if (count($urls) === 8) {
            break;
        }
    }
    return strings($s, "id blurb contentHtml") + [
        "icon" => text($s, "icon") ?: ICONS[$kind],
        "title" => text($s, "title") ?: ucfirst($kind) . " section",
        "imageUrls" => $urls,
        "panelSpan" => $span,
        "optional" => $kind === "privacy" && ($s["optional"] ?? false) === true,
        "guideStepId" => $kind === "explanation" ? text($s, "guideStepId") : null,
    ];
}
function revision(array $d, string $kind, string $lang, string $key): array
{
    $version = $d["version"] ?? 0;
    $color = text($d, "headerColor");
    return strings($d, "summary description") + [
        "id" => (string) $d["_id"],
        "documentKind" => $kind,
        "contextKey" => $key,
        "lang" => $lang,
        "languageLabel" => LANGUAGES[$lang],
        "version" => $version,
        "title" => text($d, "title") ?: ucfirst($kind) . " revision v$version",
        "headerColor" => in_array($color, ["blue", "green", "rose", "violet", "slate"], true) ? $color : "amber",
        "presentation" => $kind === "explanation" && text($d, "presentation") === "tour" ? "tour" : "document",
        "sections" => array_map(fn($s) => section($s, $kind), $d["sections"] ?? []),
        "active" => $d["active"] ?? false,
        "isSystem" => $d["isSystem"] ?? false,
        "createdAtIso" => text($d, "createdDate"),
        "createdByUserId" => text($d, "createdUser"),
        "updatedAtIso" => text($d, "updatedDate"),
        "updatedByUserId" => text($d, "updatedUser"),
    ];
}
function documents(Server $app): void
{
    foreach (array_keys(ICONS) as $kind) {
        $app->route("GET", "/$kind/active", function (Context $ctx) use ($kind) {
            $lang = language($ctx);
            $result = [
                "activeRevision" => null,
                "revisions" => [],
                "auditTrail" => [],
                "availableLanguages" => [],
                "guideFields" => [],
            ];
            $q = ["baseGroupId" => null, "documentType" => $kind, "lang" => $lang, "active" => true];
            $key = "";
            if ($kind === "explanation") {
                $key = text($ctx->query, "contextKey");
                if ($key === "") {
                    return $result;
                }
                $q["contextKey"] = $key;
                $result["guideFields"] = $ctx->db->helpCenterGuideFields
                    ->find(
                        ["screenKey" => $key],
                        [
                            "sort" => ["order" => 1],
                            "projection" => [
                                "_id" => 0,
                                "id" => 1,
                                "screenKey" => 1,
                                "group" => 1,
                                "i18nKey" => 1,
                                "order" => 1,
                            ],
                        ],
                    )
                    ->toArray();
            }
            $d = $ctx->db->helpCenterRevisions->findOne($q, ["sort" => ["version" => -1]]);
            if ($d) {
                $result["activeRevision"] = revision($d, $kind, $lang, $key);
                $result["revisions"][] = $result["activeRevision"];
            }
            return $result;
        });
    }
}
