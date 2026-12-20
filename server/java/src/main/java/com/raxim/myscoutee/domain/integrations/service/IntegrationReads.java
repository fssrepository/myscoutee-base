package com.raxim.myscoutee.domain.integrations.service;

import com.raxim.myscoutee.domain.integrations.service.IntegrationTokens.AuthenticatedIntegrationClient;
import org.springframework.security.core.Authentication;

public interface IntegrationReads {
    String requireRead(Authentication authentication, String domain);
    AuthenticatedIntegrationClient requireClient(Authentication authentication);
}
