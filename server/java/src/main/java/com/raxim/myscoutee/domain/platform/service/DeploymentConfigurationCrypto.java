package com.raxim.myscoutee.domain.platform.service;

import java.security.SecureRandom;

import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.stereotype.Component;

import com.raxim.myscoutee.domain.platform.config.OperatorConfigurationProperties;
import com.raxim.myscoutee.domain.platform.document.DeploymentConfiguration;

@Component
public class DeploymentConfigurationCrypto extends DeploymentSecrets {
    @Autowired
    public DeploymentConfigurationCrypto(OperatorConfigurationProperties properties) {
        super(properties);
    }

    DeploymentConfigurationCrypto(OperatorConfigurationProperties properties, SecureRandom secureRandom) {
        super(properties, secureRandom);
    }

    public String unavailableReason(DeploymentConfiguration configuration) {
        try {
            verifyKey();
            if (configuration == null) {
                return null;
            }
            DeploymentConfiguration.Firebase firebase = configuration.getFirebase();
            if (firebase != null) {
                verify(
                        OperatorConfigurationService.FIREBASE_AUTHENTICATION_PURPOSE,
                        firebase.getAuthenticationCredentialEnvelope());
                verify(
                        OperatorConfigurationService.FIREBASE_MESSAGING_PURPOSE,
                        firebase.getMessagingCredentialEnvelope());
            }
            return null;
        } catch (IllegalStateException | IllegalArgumentException exception) {
            return exception.getMessage();
        }
    }
}
