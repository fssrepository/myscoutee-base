<?php
declare(strict_types=1);
namespace MyScoutee;
use Workerman\Protocols\Http\Response;
require_once __DIR__ . "/credentials.php";

require_once __DIR__ . "/update.php";
require_once __DIR__ . "/firebase.php";
const FIREBASE_KINDS = ["authentication", "messaging"];
function firebaseView(array $f): array
{
    $client = strings(
        is_array($f["publicClient"] ?? null) ? $f["publicClient"] : [],
        "apiKey authDomain storageBucket messagingSenderId appId measurementId vapidKey",
    ) + ["projectId" => text($f, "projectId"), "revision" => $f["revision"] ?? 0];
    $ready = true;
    foreach (["projectId", "apiKey", "authDomain", "messagingSenderId", "appId", "vapidKey"] as $field) {
        if ($client[$field] === "") {
            $ready = false;
        }
    }
    $view = [
        "projectId" => $client["projectId"],
        "publicConfiguration" => $client,
        "active" => ($f["active"] ?? false) === true,
        "activatedAt" => $f["activatedAt"] ?? null,
    ];
    foreach (FIREBASE_KINDS as $kind) {
        $view[$kind . "CredentialConfigured"] = isset($f[$kind . "CredentialEnvelope"]);
        $view[$kind . "TestedAt"] = $f[$kind . "TestedAt"] ?? null;
        $ready =
            $ready &&
            $view[$kind . "CredentialConfigured"] &&
            ($f[$kind . "TestedRevision"] ?? null) === $client["revision"];
    }
    return $view + ["readyToActivate" => $ready];
}
function publicDeploymentResponse(array $view, array $doc, string $raw): Response
{
    if (is_bool($doc["interfaceModeSwitchEnabled"] ?? null)) {
        $view["interfaceModeSwitchEnabled"] = $doc["interfaceModeSwitchEnabled"];
    }
    $entry = json_decode($raw);
    $selected = $entry->defaultWorkspaceType ?? null;
    $available = $entry->availableWorkspaceTypes ?? null;
    if (is_array($available) && array_all($available, static fn($type) => is_string($type)) && in_array($selected, $available, true)) {
        $view["defaultWorkspaceType"] = $selected;
        $view["availableWorkspaceTypes"] = $available;
    }
    return json($view, 200, ["Cache-Control" => "no-store", "Vary" => "User-Agent"]);
}

function deploymentConfiguration(Context $ctx): array|Response
{
    $client = str_ends_with($ctx->request->path(), "/firebase-config");
    try {
        $result = readDeploymentConfiguration($ctx, $client);
    } catch (Rejected $error) {
        if (!$client) {
            throw $error;
        }
        $result = new Response($error->getCode(), HEADERS);
    }
    if ($client) {
        $result->header("Cache-Control", "no-store")->header("Pragma", "no-cache");
    }
    return $result;
}

function deploymentViews(array $d): array
{
    $b = $d["branding"];
    $f = $d["firebase"] ?? null;
    $privacy = $d["privacyContact"] ?? null;
    $index = $b["logoCharacterIndex"] ?? 0;
    $revision = $f["revision"] ?? 0;
    if (!is_array($b) || !is_array($f) || !isset($d["integration"], $b["logoUrl"], $f["projectId"])
        || !is_array($privacy) || !is_array($d["socialLinks"] ?? null) || !array_is_list($d["socialLinks"])
        || !is_int($b["revision"] ?? null) || $b["revision"] < 0 || !is_int($revision) || $revision < 0
        || !is_int($index) || $index < -1 || $index >= mb_strlen(text($b, "productName"))) {
        reject(503);
    }
    $privacyContact = strings($privacy, "dataControllerName privacyContactEmail");
    $owner = $privacyContact["dataControllerName"];
    $mail = $privacyContact["privacyContactEmail"];
    if (($privacy["dataControllerName"] ?? "") !== $owner || ($privacy["privacyContactEmail"] ?? "") !== $mail
        || !validPrivacyContact($owner, $mail)) {
        reject(503);
    }
    $privacyContact["configured"] = $owner !== "";
    try {
        $links = configSocialLinks($d["socialLinks"], true);
    } catch (Rejected) {
        reject(503);
    }
    $branding = strings($b, "productName homeLabel logoUrl") + [
        "logoCharacterIndex" => $index, "revision" => $b["revision"], "socialLinks" => $links,
    ];
    $firebase = firebaseView($f);
    if ($branding["productName"] === "" || $branding["homeLabel"] === "" ||
        ($firebase["active"] && !$firebase["readyToActivate"])) {
        reject(503);
    }
    return [$branding, $privacyContact, $firebase];
}

function readDeploymentConfiguration(Context $ctx, bool $client): array|Response
{
    $operator = str_starts_with($ctx->request->path(), "/operator/");
    if ($operator && !identify($ctx)["operator"]) {
        reject(403);
    }
    if ($client && $ctx->demo) {
        return new Response(204, HEADERS);
    }
    try {
        $d = $ctx->db->deploymentConfigurations->findOne(["_id" => "deployment-configuration"]);
    } catch (\MongoDB\Driver\Exception\Exception | \MongoDB\Exception\Exception) {
        reject(503);
    }
    // Stable 1.x deployment schemas starting at 1.6.0.
    $schema = $d["schemaVersion"] ?? null;
    if (!is_string($schema) || !preg_match('/\A1\.(?:[6-9]|[1-9][0-9]+)\.(?:0|[1-9][0-9]*)\z/', $schema)) {
        reject(503);
    }
    if (empty($d["branding"]) || !isset($d["version"])) {
        reject(503);
    }
    if ($ctx->request->method() === "POST") {
        $result = verifyFirebaseActivation($ctx, $d);
        if ($result !== null) {
            return $result;
        }
    }
    if ($ctx->request->method() === "PUT") {
        $d = updateConfiguration($ctx, $d);
    }
    [$branding, $privacyContact, $firebase] = deploymentViews($d);
    if ($client) {
        if (!$firebase["active"]) {
            return new Response(204, HEADERS);
        }
        foreach (FIREBASE_KINDS as $kind) {
            unseal("firebase-" . $kind . "-credential", $d["firebase"][$kind . "CredentialEnvelope"]);
        }
        return json($firebase["publicConfiguration"]);
    }
    if ($operator) {
        return [
            "capability" => "AVAILABLE",
            "unavailableReason" => null,
            "adminEmails" => catalog($ctx)->settings()["adminEmails"] ?? [],
            "branding" => $branding,
            "privacyContact" => $privacyContact,
            "socialLinks" => $branding["socialLinks"],
            "integration" => ["publicBaseUrl" => $d["integration"]["publicBaseUrl"] ?? null],
            "firebase" => $firebase,
            "updatedAt" => $d["updatedAt"] ?? null,
        ];
    }
    $branding["privacyContact"] = $privacyContact;
    $branding["firebaseMessagingConfigured"] = $firebase["messagingCredentialConfigured"];
    return publicDeploymentResponse($branding, $d, $ctx->request->header("x-myscoutee-landing", ""));
}
function configuration(Server $app): void
{
    $app->route("POST", "/operator/configuration/tests", deploymentConfiguration(...));
    $app->route("POST", "/operator/configuration/firebase/activate", deploymentConfiguration(...));
    $app->route("PUT", "/operator/configuration", deploymentConfiguration(...));
    foreach (
        ["/deployment/configuration", "/deployment/configuration/firebase-config", "/operator/configuration"]
        as $path
    ) {
        $app->route("GET", $path, deploymentConfiguration(...));
    }
}
