package com.raxim.myscoutee.domain.platform.mapper;

import java.net.URI;
import java.net.URISyntaxException;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Locale;
import java.util.Set;
import java.util.regex.Pattern;
import org.springframework.util.StringUtils;
import com.raxim.myscoutee.domain.platform.document.DeploymentDocument;
import com.raxim.myscoutee.domain.platform.dto.DeploymentDtos.DeploymentBrandingDto;
import com.raxim.myscoutee.domain.platform.dto.DeploymentDtos.DeploymentPrivacyContactDto;
import com.raxim.myscoutee.domain.platform.dto.DeploymentDtos.DeploymentSocialLinkDto;
import com.raxim.myscoutee.domain.platform.dto.DeploymentDtos.FirebaseConfigurationDto;
import com.raxim.myscoutee.domain.platform.dto.DeploymentDtos.FirebasePublicConfigurationDto;

public abstract class DeploymentMapper {
    private static final Pattern PROVIDER_PATTERN =
            Pattern.compile("^[a-z0-9][a-z0-9._-]*$");

    public DeploymentBrandingDto toBranding(DeploymentDocument configuration) {
        DeploymentDocument.Branding branding = configuration.getBranding();
        return new DeploymentBrandingDto(
                requireText(branding.getProductName(), "Deployment product name"),
                logoCharacterIndex(branding),
                requireText(branding.getHomeLabel(), "Deployment home label"),
                safeText(branding.getLogoUrl()),
                branding.getRevision(),
                toSocialLinks(configuration));
    }

    public DeploymentPrivacyContactDto toPrivacyContact(
            DeploymentDocument configuration) {
        DeploymentDocument.PrivacyContact privacyContact =
                configuration.getPrivacyContact();
        String dataControllerName = safeText(
                privacyContact == null
                        ? null
                        : privacyContact.getDataControllerName());
        String privacyContactEmail = safeText(
                privacyContact == null
                        ? null
                        : privacyContact.getPrivacyContactEmail())
                .toLowerCase(Locale.ROOT);
        boolean configured = StringUtils.hasText(dataControllerName)
                && StringUtils.hasText(privacyContactEmail);
        return new DeploymentPrivacyContactDto(
                configured,
                dataControllerName,
                privacyContactEmail);
    }

    public FirebaseConfigurationDto toFirebaseConfiguration(
            DeploymentDocument configuration) {
        DeploymentDocument.Firebase firebase =
                configuration.getFirebase();
        DeploymentDocument.FirebasePublicClient publicClient =
                firebase.getPublicClient();
        long firebaseRevision = firebaseRevision(firebase);
        boolean readyToActivate =
                firebase.getAuthenticationCredentialEnvelope() != null
                && firebase.getMessagingCredentialEnvelope() != null
                && completePublicConfiguration(firebase, publicClient)
                && Long.valueOf(firebaseRevision).equals(
                        firebase.getAuthenticationTestedRevision())
                && Long.valueOf(firebaseRevision).equals(
                        firebase.getMessagingTestedRevision());
        return new FirebaseConfigurationDto(
                safeText(firebase.getProjectId()),
                firebase.getAuthenticationCredentialEnvelope() != null,
                firebase.getMessagingCredentialEnvelope() != null,
                toPublicFirebaseConfiguration(firebase, publicClient),
                firebase.isActive(),
                readyToActivate,
                blankToNull(firebase.getAuthenticationTestedAt()),
                blankToNull(firebase.getMessagingTestedAt()),
                blankToNull(firebase.getActivatedAt()));
    }

    public FirebasePublicConfigurationDto toPublicFirebaseConfiguration(
            DeploymentDocument configuration) {
        DeploymentDocument.Firebase firebase =
                configuration.getFirebase();
        return toPublicFirebaseConfiguration(
                firebase,
                firebase.getPublicClient());
    }

    public List<DeploymentSocialLinkDto> toSocialLinks(
            DeploymentDocument configuration) {
        if (configuration.getSocialLinks() == null) {
            throw new IllegalStateException(
                    "Deployment social-link seed is missing.");
        }
        Set<String> providers = new LinkedHashSet<>();
        Set<String> urls = new LinkedHashSet<>();
        return configuration.getSocialLinks().stream()
                .map(link -> {
                    if (link == null) {
                        throw new IllegalStateException(
                                "Deployment social link is invalid.");
                    }
                    String provider = requiredSocialText(
                            link.getProvider(),
                            32,
                            "provider")
                            .toLowerCase(Locale.ROOT);
                    if (!PROVIDER_PATTERN.matcher(provider).matches()) {
                        throw new IllegalStateException(
                                "Deployment social-link provider is invalid.");
                    }
                    String url = socialUrl(link.getUrl());
                    if (!providers.add(provider) || !urls.add(url)) {
                        throw new IllegalStateException(
                                "Deployment social links contain a duplicate "
                                        + "provider or URL.");
                    }
                    return new DeploymentSocialLinkDto(
                            provider,
                            requiredSocialText(link.getLabel(), 80, "label"),
                            url,
                            optionalSocialText(link.getIcon(), 64, "icon"),
                            optionalSocialText(link.getHandle(), 80, "handle"));
                })
                .toList();
    }

    protected String requireText(String value, String fieldName) {
        if (!StringUtils.hasText(value)) {
            throw new IllegalStateException(fieldName + " is missing.");
        }
        return value.trim();
    }

    protected String blankToNull(String value) {
        return StringUtils.hasText(value) ? value.trim() : null;
    }

    protected String safeText(String value) {
        return value == null ? "" : value.trim();
    }

    protected int logoCharacterIndex(
            DeploymentDocument.Branding branding) {
        return branding.getLogoCharacterIndex() == null
                ? 0
                : branding.getLogoCharacterIndex();
    }

    private FirebasePublicConfigurationDto toPublicFirebaseConfiguration(
            DeploymentDocument.Firebase firebase,
            DeploymentDocument.FirebasePublicClient publicClient) {
        return new FirebasePublicConfigurationDto(
                firebaseRevision(firebase),
                safeText(publicClient == null
                        ? null
                        : publicClient.getApiKey()),
                safeText(publicClient == null
                        ? null
                        : publicClient.getAuthDomain()),
                safeText(firebase == null ? null : firebase.getProjectId()),
                safeText(publicClient == null
                        ? null
                        : publicClient.getStorageBucket()),
                safeText(publicClient == null
                        ? null
                        : publicClient.getMessagingSenderId()),
                safeText(publicClient == null
                        ? null
                        : publicClient.getAppId()),
                safeText(publicClient == null
                        ? null
                        : publicClient.getMeasurementId()),
                safeText(publicClient == null
                        ? null
                        : publicClient.getVapidKey()));
    }

    private long firebaseRevision(
            DeploymentDocument.Firebase firebase) {
        return firebase == null || firebase.getRevision() == null
                ? 0L
                : Math.max(0L, firebase.getRevision());
    }

    private boolean completePublicConfiguration(
            DeploymentDocument.Firebase firebase,
            DeploymentDocument.FirebasePublicClient publicClient) {
        return firebase != null
                && publicClient != null
                && StringUtils.hasText(firebase.getProjectId())
                && StringUtils.hasText(publicClient.getApiKey())
                && StringUtils.hasText(publicClient.getAuthDomain())
                && StringUtils.hasText(publicClient.getMessagingSenderId())
                && StringUtils.hasText(publicClient.getAppId())
                && StringUtils.hasText(publicClient.getVapidKey());
    }

    private String requiredSocialText(
            String value,
            int maximumLength,
            String fieldName) {
        String normalized = optionalSocialText(
                value,
                maximumLength,
                fieldName);
        if (!StringUtils.hasText(normalized)) {
            throw new IllegalStateException(
                    "Deployment social-link " + fieldName + " is missing.");
        }
        return normalized;
    }

    private String optionalSocialText(
            String value,
            int maximumLength,
            String fieldName) {
        String normalized = value == null ? "" : value.trim();
        if (normalized.codePointCount(0, normalized.length()) > maximumLength
                || normalized.chars().anyMatch(Character::isISOControl)) {
            throw new IllegalStateException(
                    "Deployment social-link " + fieldName + " is invalid.");
        }
        return StringUtils.hasText(normalized) ? normalized : null;
    }

    private String socialUrl(String value) {
        String normalized = requiredSocialText(value, 2048, "URL");
        try {
            URI uri = new URI(normalized);
            if (!"https".equalsIgnoreCase(uri.getScheme())
                    || !StringUtils.hasText(uri.getHost())
                    || uri.getUserInfo() != null) {
                throw new IllegalStateException(
                        "Deployment social-link URL is invalid.");
            }
            return normalized;
        } catch (URISyntaxException exception) {
            throw new IllegalStateException(
                    "Deployment social-link URL is invalid.",
                    exception);
        }
    }
}
