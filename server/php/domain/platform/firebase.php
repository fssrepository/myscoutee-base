<?php
declare(strict_types=1);
namespace MyScoutee;
use Firebase\JWT\JWT;
use GuzzleHttp\Client;

final class FirebaseDeliveryFailure extends \RuntimeException
{
    public function __construct(public readonly bool $invalidDevice)
    {
        parent::__construct("Firebase delivery failed");
    }
}
final class Firebase
{
    const OAUTH = "https://oauth2.googleapis.com/token";
    const LABEL = "operator.configuration.firebase.test.";
    private string $project;
    private array $account;
    private Client $client;
    private int $expires = 0;
    private string $token;
    public function __construct(string $project, string $credential)
    {
        $this->account = json_decode($credential, true, flags: JSON_THROW_ON_ERROR);
        $this->project = $project ?: text($this->account, "project_id");
        if (
            !preg_match('/^[a-zA-Z0-9._:-]+$/D', $this->project) ||
            in_array($this->project, [".", ".."], true) ||
            (!empty($this->account["project_id"]) && $this->account["project_id"] !== $this->project) ||
            $this->account["type"] !== "service_account" ||
            empty($this->account["client_email"])
        ) {
            reject(400);
        }
        $this->client = new Client([
            "allow_redirects" => false,
            "proxy" => "",
            "timeout" => 10,
            "connect_timeout" => 5,
        ]);
    }
    private function access(): string
    {
        $t = time();
        if ($this->expires <= $t) {
            $a = $this->account;
            $assertion = JWT::encode(
                [
                    "iss" => $a["client_email"],
                    "scope" => "https://www.googleapis.com/auth/cloud-platform",
                    "aud" => self::OAUTH,
                    "iat" => $t,
                    "exp" => $t + 3600,
                ],
                $a["private_key"],
                "RS256",
                $a["private_key_id"] ?? null,
            );
            $response = $this->client->post(self::OAUTH, [
                "form_params" => [
                    "grant_type" => "urn:ietf:params:oauth:grant-type:jwt-bearer",
                    "assertion" => $assertion,
                ],
            ]);
            $result = json_decode((string) $response->getBody(), true, flags: JSON_THROW_ON_ERROR);
            if (empty($result["access_token"])) {
                reject(503);
            }
            $this->token = $result["access_token"];
            $this->expires = $t + min(3600, (int) $result["expires_in"]) - 60;
        }
        return $this->token;
    }
    private function call(string $url, ?array $data = null, ?string $origin = null): array
    {
        $args = [
            "http_errors" => false,
            "headers" => $origin
                ? ["Origin" => $origin, "Referer" => $origin . "/"]
                : ["Authorization" => "Bearer " . $this->access()],
        ];
        if ($data !== null) {
            $args["json"] = $data;
        }
        $response = $this->client->request($data !== null ? "POST" : "GET", $url, $args);
        if ($response->getStatusCode() !== 200) {
            $result = json_decode((string) $response->getBody(), true);
            foreach ($result["error"]["details"] ?? [] as $detail) {
                $code = text($detail, "errorCode");
                if ($code !== "") {
                    throw new FirebaseDeliveryFailure(in_array($code, ["UNREGISTERED", "INVALID_ARGUMENT"], true));
                }
            }
            reject(503);
        }
        return json_decode((string) $response->getBody(), true, flags: JSON_THROW_ON_ERROR);
    }
    public function send(array $payload): void
    {
        $sent = $this->call("https://fcm.googleapis.com/v1/projects/" . $this->project . "/messages:send", [
            "message" => $payload,
        ]);
        if (!str_starts_with(text($sent, "name"), "projects/" . $this->project . "/messages/")) {
            reject(503);
        }
    }
    public function verify(array $c, string $kind, array $q, string $title, string $notice): bool
    {
        foreach (["apiKey", "messagingSenderId", "appId", "authDomain"] as $k) {
            if (!text($c, $k)) {
                return false;
            }
        }
        if (in_array($c["appId"], [".", ".."], true)) {
            return false;
        }
        $actual = $this->call(
            "https://firebase.googleapis.com/v1beta1/projects/" .
                $this->project .
                "/webApps/" .
                rawurlencode($c["appId"]) .
                "/config",
        );
        $expected = strings($c, "apiKey messagingSenderId appId measurementId storageBucket") + [
            "projectId" => $this->project,
            "projectNumber" => $c["messagingSenderId"],
        ];
        foreach ($expected as $k => $v) {
            if ($v !== "" && text($actual, $k) !== $v && !($k === "storageBucket" && !text($actual, $k))) {
                return false;
            }
        }
        if ($kind === "messaging") {
            $key = base64_decode(strtr($c["vapidKey"], "-_", "+/"), true);
            if (!$key || strlen($key) !== 65 || ord($key[0]) !== 4) {
                return false;
            }
            $der = hex2bin("3059301306072a8648ce3d020106082a8648ce3d030107034200") . $key;
            if (
                !openssl_pkey_get_public(
                    "-----BEGIN PUBLIC KEY-----\n" .
                        chunk_split(base64_encode($der), 64, "\n") .
                        "-----END PUBLIC KEY-----\n",
                )
            ) {
                return false;
            }
            foreach (array_unique([text($q, "browserReadinessToken"), text($q, "destinationToken")]) as $dest) {
                if ($dest !== "") {
                    $this->send([
                        "token" => $dest,
                        "notification" => ["title" => $title, "body" => $notice],
                        "data" => ["operator_capability_test" => "true"],
                    ]);
                }
            }
            return true;
        }
        $api = "https://identitytoolkit.googleapis.com/";
        $admin = $api . "v2/projects/" . $this->project;
        $config = $this->call($admin . "/config?fields=name,authorizedDomains,signIn(email(enabled,passwordRequired))");
        $domain = fn($s) => strtolower(rtrim(trim($s), "."));
        if (
            !array_any($config["authorizedDomains"], fn($d) => $domain($d) === $domain($c["authDomain"])) ||
            ($config["signIn"]["email"]["enabled"] ?? false) !== true
        ) {
            return false;
        }
        $provider = $this->call($admin . "/defaultSupportedIdpConfigs/google.com?fields=name,enabled,clientId");
        if (
            ($provider["enabled"] ?? false) !== true ||
            empty($provider["clientId"]) ||
            !str_ends_with(text($provider, "name"), "/defaultSupportedIdpConfigs/google.com")
        ) {
            return false;
        }
        $origin = "https://" . $c["authDomain"];
        $result = $this->call(
            $api . "v1/accounts:createAuthUri?key=" . rawurlencode($c["apiKey"]),
            ["providerId" => "google.com", "continueUri" => $origin . "/entry"],
            $origin,
        );
        if (text($result, "providerId") !== "google.com" || empty($result["authUri"]) || empty($result["sessionId"])) {
            return false;
        }
        $this->call($api . "v1/projects/" . $this->project . "/accounts:lookup", [
            "localId" => ["myscoutee-operator-capability-test"],
        ]);
        return true;
    }
}

function verifyFirebaseActivation(Context $ctx, array &$d): ?array
{
    $f = &$d["firebase"];
    $testedAt = now();
    $save = function () use ($ctx, &$d, $testedAt) {
        $r = $ctx->db->deploymentConfigurations->updateOne(
            ["_id" => $d["_id"], "version" => $d["version"]],
            ['$set' => ["firebase" => $d["firebase"], "updatedAt" => $testedAt], '$inc' => ["version" => 1]],
        );
        if ($r->getMatchedCount() !== 1) {
            reject(409);
        }
        $d["updatedAt"] = $testedAt;
    };
    if (str_ends_with($ctx->request->path(), "/activate")) {
        if ($ctx->demo || !firebaseView($f)["readyToActivate"]) {
            reject(409);
        }
        foreach (FIREBASE_KINDS as $k) {
            unseal("firebase-" . $k . "-credential", $f[$k . "CredentialEnvelope"]);
        }
        $f["active"] = true;
        $f["activatedAt"] = $testedAt;
        $save();
        return null;
    }
    $q = $ctx->body();
    $k = match ($q["kind"] ?? null) {
        "FIREBASE_AUTHENTICATION" => "authentication",
        "FIREBASE_MESSAGING" => "messaging",
        default => reject(400),
    };
    if (
        max(mb_strlen(text($q, "browserReadinessToken")), mb_strlen(text($q, "destinationToken"))) > 4096 ||
        mb_strlen(text($q, "browserAppId")) > 256
    ) {
        reject(400);
    }
    $ok = false;
    $result = $ctx->demo ? "demo" : $k . ".unavailable";
    if (!$ctx->demo && !empty($f["projectId"]) && isset($f[$k . "CredentialEnvelope"])) {
        $c = $f["publicClient"] ?? [];
        if (
            $k === "messaging" &&
            (!text($q, "browserReadinessToken") ||
                !text($q, "browserAppId") ||
                text($q, "browserAppId") !== text($c, "appId") ||
                ($q["browserConfigurationRevision"] ?? null) !== ($f["revision"] ?? 0))
        ) {
            $result = $k . ".proof";
        } else {
            try {
                $service = new Firebase(
                    $f["projectId"],
                    unseal("firebase-" . $k . "-credential", $f[$k . "CredentialEnvelope"]),
                );
                $ok = $service->verify(
                    $c,
                    $k,
                    $q,
                    $d["branding"]["productName"],
                    message($ctx, Firebase::LABEL . "messaging.success"),
                );
            } catch (\Throwable) {
                $ok = false;
            }
            $result = $k . ($ok ? ".success" : ".failed");
        }
        $f[$k . "TestedRevision"] = $ok ? $f["revision"] ?? 0 : null;
        $f[$k . "TestedAt"] = $ok ? $testedAt : null;
        if (!$ok) {
            $f["active"] = false;
            $f["activatedAt"] = null;
        }
        $save();
    }
    return [
        "kind" => $q["kind"],
        "success" => $ok,
        "testedAt" => $testedAt,
        "message" => message($ctx, Firebase::LABEL . $result),
        "firebase" => $ctx->demo ? null : firebaseView($f),
    ];
}
