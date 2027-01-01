<?php
declare(strict_types=1);
namespace MyScoutee;

require __DIR__ . "/../../vendor/autoload.php";
require __DIR__ . "/../common/bootstrap.php";
require __DIR__ . "/../domain/platform/configuration.php";

function testDeploymentLandingEntry(): void
{
    $brand = ["productName" => "Sample"];
    $doc = ["interfaceModeSwitchEnabled" => false];
    $entry = ["defaultWorkspaceType" => "work", "availableWorkspaceTypes" => ["work", "dating"]];
    foreach ([
        ["", [], $brand],
        ["{", $doc, $brand + $doc],
        ["null", $doc, $brand + $doc],
        ['{"defaultWorkspaceType":"work","availableWorkspaceTypes":["dating"]}', $doc, $brand + $doc],
        ['{"defaultWorkspaceType":"work","availableWorkspaceTypes":["work",1]}', $doc, $brand + $doc],
        [json_encode($entry + ["apps" => ["private" => []], "interfaceModeSwitchEnabled" => true]), $doc, $brand + $doc + $entry],
    ] as [$header, $stored, $expected]) {
        $response = publicDeploymentResponse($brand, $stored, $header);
        if ($response->getStatusCode() !== 200 || $response->getHeader("Cache-Control") !== "no-store"
            || $response->getHeader("Vary") !== "User-Agent" || json_decode($response->rawBody(), true) !== $expected) {
            throw new \RuntimeException("Unexpected public deployment response for " . $header);
        }
    }
}

testDeploymentLandingEntry();
echo "PASS testDeploymentLandingEntry\n";
