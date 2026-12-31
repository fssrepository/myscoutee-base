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
        $f["publicClient"] ?? [],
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
function deploymentConfiguration(Context $ctx): array|Response
{
    $path = $ctx->request->path();
    $operator = str_starts_with($path, "/operator/");
    $client = str_ends_with($path, "/firebase-config");
    if ($operator && !identify($ctx)["operator"]) {
        reject(403);
    }
    if ($client && $ctx->demo) {
        return new Response(204, HEADERS);
    }
    $d = $ctx->db->deploymentConfigurations->findOne(["_id" => "deployment-configuration"]);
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
    $b = $d["branding"];
    $privacyContact = strings($d["privacyContact"] ?? [], "dataControllerName privacyContactEmail");
    $privacyContact["configured"] = !in_array("", $privacyContact, true);
    $branding = strings($b, "productName homeLabel logoUrl") + [
        "logoCharacterIndex" => $b["logoCharacterIndex"] ?? 0,
        "revision" => $b["revision"] ?? 0,
        "socialLinks" => $d["socialLinks"] ?? [],
    ];
    $firebase = firebaseView($d["firebase"] ?? []);
    if (
        !$branding["productName"] ||
        !$branding["homeLabel"] ||
        ($firebase["active"] && !$firebase["readyToActivate"])
    ) {
        reject(503);
    }
    if ($client) {
        if (!$firebase["active"]) {
            return new Response(204, HEADERS);
        }
        foreach (FIREBASE_KINDS as $kind) {
            unseal("firebase-" . $kind . "-credential", $d["firebase"][$kind . "CredentialEnvelope"]);
        }
        return json($firebase["publicConfiguration"], 200, ["Pragma" => "no-cache"]);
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
    return $branding + [
        "privacyContact" => $privacyContact,
        "firebaseMessagingConfigured" => $firebase["messagingCredentialConfigured"],
    ];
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
