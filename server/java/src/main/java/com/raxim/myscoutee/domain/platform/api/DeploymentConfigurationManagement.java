package com.raxim.myscoutee.domain.platform.api;

import com.raxim.myscoutee.domain.platform.dto.DeploymentDtos.*;

/** Validated deployment changes; persistence, encryption and activation stay with platform. */
public interface DeploymentConfigurationManagement<PublicView, Details, Update> {
    DeploymentBrandingDto branding();
    PublicView publicConfiguration();
    FirebasePublicConfigurationDto publicFirebaseConfiguration();
    Details configuration();
    Details update(Update request);
    Details activateFirebase();
    ConfigurationTestResultDto test(ConfigurationTestRequestDto request);
}
