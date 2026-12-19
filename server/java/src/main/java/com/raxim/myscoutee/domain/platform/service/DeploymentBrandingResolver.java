package com.raxim.myscoutee.domain.platform.service;

import org.springframework.stereotype.Service;

import com.raxim.myscoutee.domain.platform.api.DeploymentBranding;
import com.raxim.myscoutee.domain.platform.document.DeploymentView;
import com.raxim.myscoutee.domain.platform.repository.DeploymentConfigurations;

@Service
public class DeploymentBrandingResolver implements DeploymentBranding {
    private final DeploymentConfigurations<?> repository;

    public DeploymentBrandingResolver(DeploymentConfigurations<?> repository) {
        this.repository = repository;
    }

    public ResolvedDeploymentBranding resolve() {
        DeploymentView configuration = repository
                .findById(DeploymentView.SINGLETON_ID)
                .orElse(null);
        DeploymentView.BrandingView branding = configuration == null
                ? null : configuration.getBranding();
        return new ResolvedDeploymentBranding(
                safeText(branding == null ? null : branding.getProductName()),
                safeText(branding == null ? null : branding.getLogoUrl()),
                branding == null || branding.getRevision() == null
                        ? 0L : Math.max(0L, branding.getRevision()));
    }

    private static String safeText(String value) {
        return value == null ? "" : value.trim();
    }
}
