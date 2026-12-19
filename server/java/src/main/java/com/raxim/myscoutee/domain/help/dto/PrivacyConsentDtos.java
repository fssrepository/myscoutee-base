package com.raxim.myscoutee.domain.help.dto;

import java.util.List;

public final class PrivacyConsentDtos {
    private PrivacyConsentDtos() {}

    public record PrivacyConsentDto(
            String id,
            String userId,
            String revisionId,
            Integer revisionVersion,
            List<String> approvedOptionalSectionIds,
            String acceptedAtIso,
            String updatedAtIso,
            String source) {}

    public record PrivacyConsentSaveRequestDto(
            String userId,
            String revisionId,
            Integer revisionVersion,
            List<String> approvedOptionalSectionIds,
            String source) {}
}
