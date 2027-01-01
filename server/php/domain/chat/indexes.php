<?php
declare(strict_types=1);
namespace MyScoutee;

function ensureChatMediaIndexes(\MongoDB\Database $db): void
{
    $indexes = [];
    foreach (["url", "previewUrl"] as $field) {
        $indexes[] = ["key" => ["attachments.$field" => 1], "name" => "media_attachments_$field", "sparse" => true];
    }
    $db->chatMessages->createIndexes($indexes);
}
