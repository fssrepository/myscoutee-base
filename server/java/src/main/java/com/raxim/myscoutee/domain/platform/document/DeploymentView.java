package com.raxim.myscoutee.domain.platform.document;

import com.raxim.myscoutee.domain.platform.dto.EncryptedSecret;

/** Only the fields used for branding and live Firebase clients. */
public interface DeploymentView {
    String SINGLETON_ID = "deployment-configuration";

    BrandingView getBranding();
    FirebaseView getFirebase();

    interface BrandingView {
        String getProductName();
        String getLogoUrl();
        Long getRevision();
    }

    interface FirebaseView {
        boolean isActive();
        String getProjectId();
        Long getRevision();
        Long getAuthenticationTestedRevision();
        Long getMessagingTestedRevision();
        ClientView getPublicClient();
        EncryptedSecret getAuthenticationCredentialEnvelope();
        EncryptedSecret getMessagingCredentialEnvelope();
    }

    interface ClientView {
        String getApiKey();
        String getAuthDomain();
        String getMessagingSenderId();
        String getAppId();
        String getVapidKey();
    }
}
