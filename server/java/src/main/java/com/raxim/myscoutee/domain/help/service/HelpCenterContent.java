package com.raxim.myscoutee.domain.help.service;

import java.util.ArrayList;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Locale;
import java.util.Set;
import org.springframework.http.HttpStatus;
import org.springframework.util.StringUtils;
import org.springframework.web.server.ResponseStatusException;
import com.raxim.myscoutee.domain.help.document.HelpCenterGuideField;
import com.raxim.myscoutee.domain.help.document.HelpCenterRevision;
import com.raxim.myscoutee.domain.help.document.HelpCenterRevision.HelpCenterSection;
import com.raxim.myscoutee.domain.help.dto.HelpCenterDtos.HelpCenterGuideFieldDto;
import com.raxim.myscoutee.domain.help.dto.HelpCenterDtos.HelpCenterRevisionDto;
import com.raxim.myscoutee.domain.help.dto.HelpCenterDtos.HelpCenterSectionDto;
import com.raxim.myscoutee.domain.help.dto.HelpCenterDtos.HelpCenterStateDto;
import com.raxim.myscoutee.domain.help.dto.PrivacyConsentDtos.PrivacyConsentDto;
import com.raxim.myscoutee.domain.help.dto.PrivacyConsentDtos.PrivacyConsentSaveRequestDto;
import com.raxim.myscoutee.domain.help.repository.HelpCenterGuideFieldsRepository;
import com.raxim.myscoutee.domain.help.repository.HelpCenterRevisionsRepository;
import com.raxim.myscoutee.domain.accounts.api.AccountConsents;
import com.raxim.myscoutee.domain.access.api.ConsentAuthorization;

public abstract class HelpCenterContent {
    static final String DOCUMENT_HELP = "help";
    static final String DOCUMENT_PRIVACY = "privacy";
    static final String DOCUMENT_TERMS = "terms";
    static final String DOCUMENT_EXPLANATION = "explanation";
    static final String DEFAULT_LANG = "en";
    final HelpCenterRevisionsRepository revisionsRepository;
    final HelpCenterGuideFieldsRepository guideFieldsRepository;
    final PrivacyConsentService consents;

    HelpCenterContent(HelpCenterRevisionsRepository revisionsRepository,
            HelpCenterGuideFieldsRepository guideFieldsRepository,
            AccountConsents accountConsents, ConsentAuthorization accessControlService) {
        this.revisionsRepository = revisionsRepository;
        this.guideFieldsRepository = guideFieldsRepository;
        this.consents = new PrivacyConsentService(accountConsents, accessControlService, revisionsRepository::findById);
    }

    public abstract HelpCenterStateDto activeState(String documentType, String lang, String acceptLanguage, String contextKey);
    abstract String supportedContentLang(String value);
    abstract String languageLabel(String lang);

    public HelpCenterStateDto activeState() {
        return activeState(DOCUMENT_HELP);
    }

    public HelpCenterStateDto activeState(String documentType) {
        return activeState(documentType, DEFAULT_LANG);
    }

    public HelpCenterStateDto activeState(String documentType, String lang) {
        return activeState(documentType, lang, DEFAULT_LANG);
    }

    public HelpCenterStateDto activeState(String documentType, String lang, String acceptLanguage) {
        return activeState(documentType, lang, acceptLanguage, null);
    }

    public PrivacyConsentDto privacyConsent(String userId, String revisionId, Integer revisionVersion) {
        return consents.privacyConsent(userId, revisionId, revisionVersion);
    }

    public PrivacyConsentDto savePrivacyConsent(PrivacyConsentSaveRequestDto request) {
        return consents.savePrivacyConsent(request);
    }

    List<HelpCenterGuideFieldDto> guideFields(String kind, String contextKey) {
        if (!DOCUMENT_EXPLANATION.equals(kind) || !StringUtils.hasText(contextKey)) {
            return List.of();
        }
        return guideFieldsRepository.findAllByScreenKeyOrderByOrderAsc(contextKey).stream()
                .map(this::toGuideFieldDto)
                .toList();
    }

    HelpCenterGuideFieldDto toGuideFieldDto(HelpCenterGuideField field) {
        return new HelpCenterGuideFieldDto(
                field.getId(),
                field.getScreenKey(),
                field.getGroup(),
                field.getI18nKey(),
                field.getOrder());
    }

    HelpCenterRevisionDto toRevisionDto(HelpCenterRevision revision) {
        String kind = revisionKind(revision);
        String language = revisionLang(revision);
        return new HelpCenterRevisionDto(
                revision.getId(),
                kind,
                revisionContext(revision),
                language,
                languageLabel(language),
                revision.getVersion(),
                text(revision.getTitle(), defaultTitle(kind, revision.getVersion(), language)),
                normalize(revision.getSummary()),
                normalize(revision.getDescription()),
                headerColor(revision.getHeaderColor()),
                DOCUMENT_EXPLANATION.equals(kind) && "tour".equals(revision.getPresentation()) ? "tour" : "document",
                revision.getSections() == null
                        ? List.of()
                        : revision.getSections().stream().map(section -> toSectionDto(section, kind)).toList(),
                Boolean.TRUE.equals(revision.getActive()),
                normalize(revision.getCreatedDate()),
                normalize(revision.getCreatedUser()),
                normalize(revision.getUpdatedDate()),
                normalize(revision.getUpdatedUser()),
                revision.getIsSystem());
    }

    HelpCenterSectionDto toSectionDto(HelpCenterSection section, String kind) {
        return new HelpCenterSectionDto(
                normalize(section.getId()),
                text(section.getIcon(), defaultSectionIcon(kind)),
                text(section.getTitle(), documentLabel(kind) + " section"),
                normalize(section.getBlurb()),
                normalize(section.getContentHtml()),
                normalizeImageUrls(section.getImageUrls()),
                normalizePanelSpan(section.getPanelSpan(), section.getId()),
                DOCUMENT_PRIVACY.equals(kind) && Boolean.TRUE.equals(section.getOptional()),
                DOCUMENT_EXPLANATION.equals(kind) ? normalize(section.getGuideStepId()) : null);
    }

    String normalizePanelSpan(String panelSpan, String sectionId) {
        String normalized = normalize(panelSpan).toLowerCase(Locale.ROOT);
        if ("span-1".equals(normalized) || "compact".equals(normalized) || "single".equals(normalized) || "one".equals(normalized) || "1".equals(normalized)) {
            return "span-1";
        }
        if ("span-2".equals(normalized) || "wide".equals(normalized) || "double".equals(normalized) || "two".equals(normalized) || "2".equals(normalized)) {
            return "span-2";
        }
        if ("span-3".equals(normalized) || "full".equals(normalized) || "row".equals(normalized) || "all".equals(normalized) || "3".equals(normalized)) {
            return "span-3";
        }
        return defaultPanelSpan(sectionId);
    }

    String defaultPanelSpan(String sectionId) {
        String id = normalize(sectionId);
        if ("affinity-network".equals(id)
                || "activity-event-entry".equals(id)
                || "activity-event-actions".equals(id)
                || "activity-event-hosting".equals(id)
                || "activity-chat-message-window".equals(id)
                || "contacts-list".equals(id)
                || "contacts-card".equals(id)
                || "contacts-private-methods".equals(id)
                || "assets-entry".equals(id)
                || "assets-card".equals(id)
                || "assets-editor".equals(id)
                || "assets-requests".equals(id)
                || "assets-scope".equals(id)
                || "event-editor-main".equals(id)
                || "event-editor-subevents".equals(id)) {
            return "span-2";
        }
        return "span-1";
    }

    List<String> normalizeImageUrls(List<String> imageUrls) {
        if (imageUrls == null || imageUrls.isEmpty()) {
            return List.of();
        }
        List<String> normalized = new ArrayList<>();
        Set<String> seen = new LinkedHashSet<>();
        for (String imageUrl : imageUrls) {
            String value = normalize(imageUrl);
            if (!StringUtils.hasText(value) || !seen.add(value)) {
                continue;
            }
            normalized.add(value);
            if (normalized.size() >= 8) {
                break;
            }
        }
        return normalized;
    }

    List<HelpCenterRevision> revisionsForKind(List<HelpCenterRevision> revisions, String kind, String lang, String contextKey) {
        String language = contentLang(lang);
        String context = contextKey(kind, contextKey, false);
        boolean filterByContext = DOCUMENT_EXPLANATION.equals(kind) && StringUtils.hasText(context);
        return revisions.stream()
                .filter(revision -> kind.equals(revisionKind(revision)))
                .filter(revision -> language.equals(revisionLang(revision)))
                .filter(revision -> !filterByContext || context.equals(revisionContext(revision)))
                .peek(revision -> revision.setDocumentType(kind))
                .peek(revision -> {
                    revision.setLang(language);
                    revision.setContextKey(revisionContext(revision));
                    revision.setLanguageLabel(languageLabel(language));
                })
                .toList();
    }

    String revisionContext(HelpCenterRevision revision) {
        return contextKey(revisionKind(revision), revision == null ? null : revision.getContextKey(), false);
    }

    String contextKey(String kind, String contextKey, boolean required) {
        if (!DOCUMENT_EXPLANATION.equals(kind)) {
            return "";
        }
        String normalized = normalize(contextKey);
        if (!StringUtils.hasText(normalized) && !required) {
            return "";
        }
        if (!StringUtils.hasText(normalized)) {
            throw new ResponseStatusException(HttpStatus.BAD_REQUEST, "Explanation context is required.");
        }
        if (required && !guideFieldsRepository.existsByScreenKey(normalized)) {
            throw new ResponseStatusException(HttpStatus.BAD_REQUEST, "Unknown explanation context.");
        }
        return normalized;
    }

    String revisionKind(HelpCenterRevision revision) {
        return documentKind(revision == null ? null : revision.getDocumentType());
    }

    String revisionLang(HelpCenterRevision revision) {
        return contentLang(revision == null ? null : revision.getLang());
    }

    String documentKind(String documentType) {
        String normalized = normalize(documentType).toLowerCase(Locale.ROOT);
        if (DOCUMENT_PRIVACY.equals(normalized)) {
            return DOCUMENT_PRIVACY;
        }
        if (DOCUMENT_TERMS.equals(normalized)) {
            return DOCUMENT_TERMS;
        }
        if (DOCUMENT_EXPLANATION.equals(normalized)) {
            return DOCUMENT_EXPLANATION;
        }
        return DOCUMENT_HELP;
    }

    String defaultTitle(String kind, Integer version, String lang) {
        if (DOCUMENT_PRIVACY.equals(kind)) {
            return "Privacy revision v" + version;
        }
        if (DOCUMENT_TERMS.equals(kind)) {
            return "Terms revision v" + version;
        }
        if (DOCUMENT_EXPLANATION.equals(kind)) {
            return "Explanation revision v" + version;
        }
        return "Help revision v" + version;
    }

    String contentLang(String value) {
        return text(supportedContentLang(value), DEFAULT_LANG);
    }

    String headerColor(String value) {
        return switch (normalize(value)) {
            case "blue", "green", "rose", "violet", "slate" -> normalize(value);
            default -> "amber";
        };
    }

    String defaultSectionIcon(String kind) {
        if (DOCUMENT_PRIVACY.equals(kind)) {
            return "policy";
        }
        if (DOCUMENT_TERMS.equals(kind)) {
            return "rule";
        }
        if (DOCUMENT_EXPLANATION.equals(kind)) {
            return "tips_and_updates";
        }
        return "help_outline";
    }

    String documentLabel(String kind) {
        if (DOCUMENT_PRIVACY.equals(kind)) {
            return "Privacy";
        }
        if (DOCUMENT_TERMS.equals(kind)) {
            return "Terms";
        }
        if (DOCUMENT_EXPLANATION.equals(kind)) {
            return "Explanation";
        }
        return "Help";
    }

    String text(String value, String fallback) {
        String normalized = normalize(value);
        return StringUtils.hasText(normalized) ? normalized : fallback;
    }

    String normalize(String value) {
        return value == null ? "" : value.trim();
    }
}
