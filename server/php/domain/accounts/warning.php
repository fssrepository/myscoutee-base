<?php
declare(strict_types=1);
namespace MyScoutee;
use MongoDB\Database;
use MongoDB\Operation\FindOneAndUpdate;
use GuzzleHttp\Client;

function sendWarning(
    Database $db,
    bool $demo,
    array $cfg,
    array $brand,
    array $labels,
    array $user,
    string $id,
    float $purgeAt,
): array {
    $email = text($user, "email");
    $name = text($user, "name");
    if (!$email) {
        return ["failed"];
    }
    $hash = hash("sha256", strtolower($email));
    if ($db->emailUnsubscriptions->findOne(["_id" => $hash], ["projection" => ["_id" => 1]])) {
        return ["unsubscribed"];
    }
    $base = rtrim(
        getenv("EMAIL_BASE_URL") ?:
        (getenv("SPRING_PROFILES_ACTIVE") === "prod"
            ? "https://localhost"
            : "http://localhost"),
        "/",
    );
    $logo = (string) \GuzzleHttp\Psr7\UriResolver::resolve(
        new \GuzzleHttp\Psr7\Uri($base . "/"),
        new \GuzzleHttp\Psr7\Uri(text($brand, "logoUrl")),
    );
    if (!preg_match("~^https?://~", $base) || !preg_match("~^https?://~", $logo)) {
        return ["failed"];
    }
    $ticket = seal(
        "email-unsubscribe-v1",
        json_encode(["recipientHash" => $hash, "mode" => $demo ? "DEMO" : "REAL"], JSON_THROW_ON_ERROR),
    );
    $token = rtrim(strtr(base64_encode(json_encode($ticket, JSON_THROW_ON_ERROR)), "+/", "-_"), "=");
    $address = $cfg["fromEmail"];
    $sender = $cfg["fromName"] ?: $brand["productName"];
    $subject = $labels["account.deletion.warning.subject"];
    $body = strtr($labels["account.deletion.warning.body"], ["{{name}}" => $name, "{{purgeAt}}" => jobStamp($purgeAt)]);
    $values = [
        "logo" => $logo,
        "product" => $brand["productName"],
        "subject" => $subject,
        "body" => $body,
        "sender" => $labels["email.sender"],
        "address" => "$sender <$address>",
        "link" => $base . "/api/public/email/unsubscribe#token=" . $token,
        "action" => $labels["email.unsubscribe.action"],
    ];
    $content = [];
    static $layouts = [];
    foreach (["txt" => "text/plain", "html" => "text/html"] as $ext => $mime) {
        $layouts[$ext] ??= file_get_contents(dirname(__DIR__, 3) . "/resources/email/delivery.$ext");
        $content[] = [
            "type" => $mime,
            "value" => preg_replace_callback(
                "/{{(\w+)}}/",
                fn($m) => $ext === "txt"
                    ? $values[$m[1]]
                    : htmlspecialchars($values[$m[1]], ENT_QUOTES | ENT_SUBSTITUTE, "UTF-8"),
                $layouts[$ext],
            ),
        ];
    }
    $data = [
        "from" => ["email" => $address, "name" => $sender],
        "reply_to" => ["email" => $address],
        "subject" => $subject,
        "personalizations" => [
            ["to" => [["email" => $email, "name" => $name]], "custom_args" => ["deletionEpisode" => $id]],
        ],
        "content" => $content,
    ];
    $key = unseal("operator-email-provider", $cfg["credential"]);
    try {
        $r = new Client(["allow_redirects" => false, "http_errors" => false, "timeout" => 10])->post(
            getenv("EMAIL_SENDGRID_ENDPOINT") ?: "https://api.sendgrid.com/v3/mail/send",
            ["json" => $data, "headers" => ["Authorization" => "Bearer " . $key]],
        );
        $code = $r->getStatusCode();
        if ($code >= 200 && $code < 300) {
            return ["sent", $r->getHeaderLine("X-Message-Id")];
        }
        if ($code === 429 || $code >= 500) {
            return ["retry", null, (int) $r->getHeaderLine("Retry-After")];
        }
        return ["failed"];
    } catch (\GuzzleHttp\Exception\ConnectException $e) {
        return [in_array($e->getHandlerContext()["errno"] ?? 0, [6, 7], true) ? "retry" : "unknown"];
    } catch (\Throwable) {
        return ["unknown"];
    }
}
function accountWarnings(Database $db, bool $demo, float $at): int
{
    $days = retentionDays();
    if ($days < 5) {
        return 0;
    }
    $cfg = $db->operatorEmailConfigurations->findOne([
        "_id" => "global",
        "enabled" => true,
        "providerId" => "sendgrid",
    ]);
    if (empty($cfg["credential"])) {
        return 0;
    }
    $rows = $db->accountDeletionWarnings;
    $ts = jobStamp($at);
    $rows->updateMany(
        ["baseGroupId" => null, "status" => "sending", "startedAtIso" => ['$lt' => jobStamp($at - 120)]],
        ['$set' => ["status" => "unknown"]],
    );
    $due = [
        "baseGroupId" => null,
        "status" => "retry",
        "nextAttemptAtIso" => ['$lte' => $ts],
        "attemptCount" => ['$lt' => 4],
    ];
    $window = ['$gt' => jobStamp($at - $days * 86400), '$lte' => jobStamp($at - ($days - 5) * 86400)];
    $query = [
        "profileStatus" => "deleted",
        "deletedAtIso" => $window,
        '$expr' => ['$ne' => ['$deletedAtIso', ['$ifNull' => ['$deletionWarningFor', ""]]]],
    ];
    $sent = 0;
    $labels = $brand = null;
    $deliver = function ($c) use ($db, $demo, $at, $days, $cfg, $rows, &$sent, &$labels, &$brand) {
        $match = ["userId" => $c["userId"], "deletedAtIso" => $c["deletedAtIso"]];
        $n = $c["attemptCount"];
        $purgeAt = (float) new \DateTimeImmutable($c["deletedAtIso"])->format("U.u") + $days * 86400;
        $user = $db->users->findOne($match + ["profileStatus" => "deleted"], [
            "projection" => ["email" => 1, "name" => 1],
        ]);
        $result = ["cancelled"];
        if ($user && $purgeAt > $at) {
            $labels ??= new Catalog($db, $demo)->load("en")["data"];
            $brand ??= $db->deploymentConfigurations->findOne(
                ["_id" => "deployment-configuration"],
                ["projection" => ["branding" => 1]],
            )["branding"];
            $result = sendWarning($db, $demo, $cfg, $brand, $labels, $user, $c["_id"], $purgeAt);
        }
        $end = microtime(true);
        $status = $result[0];
        if ($status === "retry" && $n >= 4) {
            $status = "failed";
        }
        $fields = ["status" => $status, "providerMessageId" => $result[1] ?? null, "finishedAtIso" => jobStamp($end)];
        if ($status === "retry") {
            $backoff = max(1, (int) (getenv("EMAIL_ACCOUNT_WARNING_INITIAL_RETRY_DELAY_SECONDS") ?: 60)) << ($n - 1);
            $fields["nextAttemptAtIso"] = jobStamp(min($purgeAt, $end + max($backoff, $result[2] ?? 0)));
        }
        $rows->updateOne(["_id" => $c["_id"], "status" => "sending", "attemptCount" => $n], ['$set' => $fields]);
        $db->users->updateOne($match, ['$set' => ["deletionWarningFor" => $c["deletedAtIso"]]]);
        if ($status === "sent") {
            $sent++;
        }
    };
    foreach ($rows->find($due, ["sort" => ["nextAttemptAtIso" => 1, "_id" => 1], "limit" => 100]) as $r) {
        $claim = $rows->findOneAndUpdate(
            ["_id" => $r["_id"], "attemptCount" => $r["attemptCount"]] + $due,
            [
                '$set' => ["status" => "sending", "startedAtIso" => $ts],
                '$inc' => ["attemptCount" => 1],
                '$unset' => ["nextAttemptAtIso" => ""],
            ],
            ["returnDocument" => FindOneAndUpdate::RETURN_DOCUMENT_AFTER],
        );
        if ($claim) {
            $deliver($claim);
        }
    }
    foreach (
        $db->users->find($query, [
            "projection" => ["userId" => 1, "deletedAtIso" => 1],
            "sort" => ["deletedAtIso" => 1, "userId" => 1],
            "limit" => 100,
        ])
        as $u
    ) {
        $match = ["userId" => $u["userId"], "deletedAtIso" => $u["deletedAtIso"]];
        $claim = $match + [
            "_id" => $u["userId"] . ":" . $u["deletedAtIso"],
            "baseGroupId" => null,
            "status" => "sending",
            "startedAtIso" => $ts,
            "attemptCount" => 1,
        ];
        $prior = $rows->findOneAndUpdate(["_id" => $claim["_id"]], ['$setOnInsert' => $claim], ["upsert" => true]);
        if (!$prior) {
            $deliver($claim);
        } elseif ($prior["status"] !== "sending") {
            $db->users->updateOne($match, ['$set' => ["deletionWarningFor" => $u["deletedAtIso"]]]);
        }
    }
    return $sent;
}
