package com.raxim.myscoutee.domain.integrations.service;

import java.net.URI;

import org.springframework.beans.factory.annotation.Value;
import org.springframework.stereotype.Service;
import org.springframework.util.StringUtils;

import com.raxim.myscoutee.domain.platform.api.IntegrationDeployment;

@Service
public class IntegrationPublicEndpointResolver {
    private final IntegrationDeployment repository;
    private final String fallbackBaseUrl;

    public IntegrationPublicEndpointResolver(
            IntegrationDeployment repository,
            @Value("${integration.public-base-url:http://localhost/api/integrations/v1}")
            String fallbackBaseUrl) {
        this.repository = repository;
        this.fallbackBaseUrl = requirePublicBaseUrl(fallbackBaseUrl);
    }

    public String resolve() {
        String configured = repository
                .findById(IntegrationDeployment.SINGLETON_ID)
                .map(IntegrationDeployment.Configuration::getIntegration)
                .map(IntegrationDeployment.Integration::getPublicBaseUrl)
                .orElse(null);
        return StringUtils.hasText(configured)
                ? requirePublicBaseUrl(configured)
                : fallbackBaseUrl;
    }

    private static String requirePublicBaseUrl(String value) {
        String normalized = value == null
                ? ""
                : value.trim().transform(edgeText -> org.springframework.util.StringUtils.trimTrailingCharacter(edgeText, '/'));
        try {
            URI uri = URI.create(normalized);
            String scheme = uri.getScheme();
            if (("http".equalsIgnoreCase(scheme) || "https".equalsIgnoreCase(scheme))
                    && StringUtils.hasText(uri.getHost())
                    && !StringUtils.hasText(uri.getUserInfo())) {
                return normalized;
            }
        } catch (IllegalArgumentException ignored) {
            // Rejected below with one stable configuration error.
        }
        throw new IllegalStateException(
                "Integration public base URL must be an absolute HTTP(S) URL.");
    }
}
