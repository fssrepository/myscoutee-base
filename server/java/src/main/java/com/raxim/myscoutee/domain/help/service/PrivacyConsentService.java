package com.raxim.myscoutee.domain.help.service;

import com.raxim.myscoutee.domain.access.api.ConsentAuthorization;
import com.raxim.myscoutee.domain.accounts.api.AccountConsents;
import com.raxim.myscoutee.domain.accounts.api.AccountConsents.Consent;
import com.raxim.myscoutee.domain.help.document.HelpCenterRevision;
import com.raxim.myscoutee.domain.help.document.HelpCenterRevision.HelpCenterSection;
import com.raxim.myscoutee.domain.help.dto.PrivacyConsentDtos.PrivacyConsentDto;
import com.raxim.myscoutee.domain.help.dto.PrivacyConsentDtos.PrivacyConsentSaveRequestDto;
import java.util.ArrayList;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Optional;
import java.util.Set;
import java.util.function.Function;
import org.springframework.http.HttpStatus;
import org.springframework.util.StringUtils;
import org.springframework.web.server.ResponseStatusException;

public final class PrivacyConsentService {
    private final AccountConsents accountConsents;
    private final ConsentAuthorization accessControlService;
    private final Function<String, Optional<HelpCenterRevision>> revisions;

    public PrivacyConsentService(AccountConsents accountConsents, ConsentAuthorization accessControlService,
            Function<String, Optional<HelpCenterRevision>> revisions) {
        this.accountConsents = accountConsents;
        this.accessControlService = accessControlService;
        this.revisions = revisions;
    }

    public PrivacyConsentDto privacyConsent(String userId, String revisionId, Integer revisionVersion) {
        String normalizedUserId = normalize(userId);
        String normalizedRevisionId = normalize(revisionId);
        if (!StringUtils.hasText(normalizedUserId) || !StringUtils.hasText(normalizedRevisionId)) {
            throw new ResponseStatusException(HttpStatus.BAD_REQUEST, "User and privacy revision are required.");
        }
        return accountConsents.forRevisionOrLatest(normalizedUserId, normalizedRevisionId)
                .map(this::toPrivacyConsentDto)
                .orElse(null);
    }

    public PrivacyConsentDto savePrivacyConsent(PrivacyConsentSaveRequestDto request) {
        String userId = normalize(request == null ? null : request.userId());
        String revisionId = normalize(request == null ? null : request.revisionId());
        if (!StringUtils.hasText(userId) || !StringUtils.hasText(revisionId)) {
            throw new ResponseStatusException(HttpStatus.BAD_REQUEST, "User and privacy revision are required.");
        }
        if (!accessControlService.canCurrentActorSubmitPrivacyConsent(userId)) {
            throw new ResponseStatusException(HttpStatus.FORBIDDEN, "Authenticated user is not allowed to submit privacy consent for this user.");
        }

        HelpCenterRevision revision = revisions.apply(revisionId)
                .orElseThrow(() -> new ResponseStatusException(HttpStatus.NOT_FOUND, "Privacy revision not found."));
        if (!"privacy".equalsIgnoreCase(normalize(revision.getDocumentType()))) {
            throw new ResponseStatusException(HttpStatus.NOT_FOUND, "Privacy revision not found.");
        }

        return toPrivacyConsentDto(accountConsents.record(userId, revisionId,
                Math.max(1, revision.getVersion() == null ? 1 : revision.getVersion()),
                normalizeOptionalConsentSectionIds(request == null ? null : request.approvedOptionalSectionIds(), revision),
                privacyConsentSource(request == null ? null : request.source())));
    }

    private PrivacyConsentDto toPrivacyConsentDto(Consent consent) {
        return new PrivacyConsentDto(
                normalize(consent.id()),
                normalize(consent.userId()),
                normalize(consent.revisionId()),
                Math.max(1, consent.revisionVersion() == null ? 1 : consent.revisionVersion()),
                consent.approvedOptionalSectionIds() == null
                        ? List.of()
                        : consent.approvedOptionalSectionIds().stream()
                                .map(this::normalize)
                                .filter(StringUtils::hasText)
                                .distinct()
                                .sorted()
                                .toList(),
                normalize(consent.acceptedAtIso()),
                normalize(consent.updatedAtIso()),
                privacyConsentSource(consent.source()));
    }

    private List<String> normalizeOptionalConsentSectionIds(List<String> sectionIds, HelpCenterRevision revision) {
        Set<String> optionalSectionIds = new LinkedHashSet<>();
        if (revision.getSections() != null) {
            for (HelpCenterSection section : revision.getSections()) {
                String sectionId = normalize(section == null ? null : section.getId());
                if (StringUtils.hasText(sectionId) && section != null && Boolean.TRUE.equals(section.getOptional())) {
                    optionalSectionIds.add(sectionId);
                }
            }
        }
        if (sectionIds == null || sectionIds.isEmpty() || optionalSectionIds.isEmpty()) {
            return List.of();
        }
        Set<String> approvedIds = new LinkedHashSet<>();
        for (String sectionId : sectionIds) {
            String normalizedSectionId = normalize(sectionId);
            if (optionalSectionIds.contains(normalizedSectionId)) {
                approvedIds.add(normalizedSectionId);
            }
        }
        return new ArrayList<>(approvedIds);
    }

    private String privacyConsentSource(String value) {
        return "entry".equals(normalize(value)) ? "entry" : "settings";
    }

    private String normalize(String value) {
        return value == null ? "" : value.trim();
    }
}
