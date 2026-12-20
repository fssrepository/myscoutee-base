package com.raxim.myscoutee.domain.help.service;

import java.util.Comparator;
import java.util.List;
import java.util.Locale;
import org.springframework.stereotype.Service;
import org.springframework.util.StringUtils;
import com.raxim.myscoutee.domain.help.document.HelpCenterRevision;
import com.raxim.myscoutee.domain.help.dto.HelpCenterDtos.HelpCenterStateDto;
import com.raxim.myscoutee.domain.help.repository.HelpCenterGuideFieldsRepository;
import com.raxim.myscoutee.domain.help.repository.HelpCenterRevisionsRepository;
import com.raxim.myscoutee.domain.accounts.api.AccountConsents;
import com.raxim.myscoutee.domain.access.api.ConsentAuthorization;

@Service
public class HelpCenterService extends HelpCenterContent implements com.raxim.myscoutee.domain.help.api.HelpCenter {
    public HelpCenterService(HelpCenterRevisionsRepository revisionsRepository,
            HelpCenterGuideFieldsRepository guideFieldsRepository,
            AccountConsents accountConsents, ConsentAuthorization accessControlService) {
        super(revisionsRepository, guideFieldsRepository, accountConsents, accessControlService);
    }

    public HelpCenterStateDto activeState(String documentType, String lang, String acceptLanguage, String contextKey) {
        String kind = documentKind(documentType);
        String language = requestContentLang(lang, acceptLanguage);
        String context = contextKey(kind, contextKey, false);
        if (DOCUMENT_EXPLANATION.equals(kind) && !StringUtils.hasText(context)) {
            return new HelpCenterStateDto(null, List.of(), List.of(), List.of(), List.of());
        }
        HelpCenterRevision active = DOCUMENT_EXPLANATION.equals(kind)
                ? revisionsRepository.findFirstByBaseGroupIdAndDocumentTypeAndLangAndContextKeyAndActiveTrueOrderByVersionDesc(
                        null, kind, language, context).orElse(null)
                : revisionsForKind(
                    revisionsRepository.findActiveCandidates(null,
                            List.of(DOCUMENT_HELP, DOCUMENT_PRIVACY, DOCUMENT_TERMS, DOCUMENT_EXPLANATION).stream()
                                    .filter(value -> !value.equals(kind)).toList(),
                            List.of("en", "hu").stream()
                                    .filter(value -> !value.equals(language)).toList()),
                    kind,
                    language,
                    context)
                .stream()
                .filter(revision -> Boolean.TRUE.equals(revision.getActive()))
                .max(Comparator.comparing(HelpCenterRevision::getVersion, Comparator.nullsLast(Integer::compareTo)))
                .orElse(null);
        return new HelpCenterStateDto(
                active == null ? null : toRevisionDto(active),
                active == null ? List.of() : List.of(toRevisionDto(active)),
                List.of(),
                List.of(),
                guideFields(kind, context));
    }

    @Override
    String supportedContentLang(String value) {
        String normalized = normalize(value).toLowerCase(Locale.ROOT);
        int semicolonIndex = normalized.indexOf(';');
        if (semicolonIndex > 0) {
            normalized = normalized.substring(0, semicolonIndex);
        }
        int dashIndex = normalized.indexOf('-');
        if (dashIndex > 0) {
            normalized = normalized.substring(0, dashIndex);
        }
        return "hu".equals(normalized) || DEFAULT_LANG.equals(normalized) ? normalized : "";
    }

    private String requestContentLang(String explicitLang, String acceptLanguage) {
        if (StringUtils.hasText(normalize(explicitLang))) {
            return contentLang(explicitLang);
        }
        for (String candidate : normalize(acceptLanguage).split(",")) {
            String supportedLang = supportedContentLang(candidate);
            if (StringUtils.hasText(supportedLang)) {
                return supportedLang;
            }
        }
        return DEFAULT_LANG;
    }

    @Override
    String languageLabel(String lang) {
        return "hu".equals(contentLang(lang)) ? "Magyar" : "English";
    }

}
