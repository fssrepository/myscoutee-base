package com.raxim.myscoutee.domain.platform.dto;

import java.util.List;
import com.fasterxml.jackson.annotation.JsonInclude;
import jakarta.validation.Valid;
import jakarta.validation.constraints.Email;
import jakarta.validation.constraints.NotBlank;
import jakarta.validation.constraints.NotNull;
import jakarta.validation.constraints.Size;
import com.raxim.myscoutee.domain.platform.dto.DeploymentDtos.DeploymentBrandingDto;
import com.raxim.myscoutee.domain.platform.dto.DeploymentDtos.DeploymentPrivacyContactDto;
import com.raxim.myscoutee.domain.platform.dto.DeploymentDtos.DeploymentSocialLinkDto;
import com.raxim.myscoutee.domain.platform.dto.DeploymentDtos.IntegrationConfigurationDto;
import com.raxim.myscoutee.domain.platform.dto.DeploymentDtos.FirebaseConfigurationDto;
import com.raxim.myscoutee.domain.platform.dto.DeploymentDtos.BrandingUpdateDto;
import com.raxim.myscoutee.domain.platform.dto.DeploymentDtos.IntegrationUpdateDto;
import com.raxim.myscoutee.domain.platform.dto.DeploymentDtos.PrivacyContactUpdateDto;
import com.raxim.myscoutee.domain.platform.dto.DeploymentDtos.FirebaseUpdateDto;

public final class OperatorConfigurationDtos {
    private OperatorConfigurationDtos() {
    }

    @JsonInclude(JsonInclude.Include.ALWAYS)
    public record DeploymentPublicConfigurationDto(
            String productName,
            Integer logoCharacterIndex,
            String homeLabel,
            String logoUrl,
            long revision,
            boolean firebaseMessagingConfigured,
            List<DeploymentSocialLinkDto> socialLinks,
            DeploymentPrivacyContactDto privacyContact,
            @JsonInclude(JsonInclude.Include.NON_NULL) Boolean interfaceModeSwitchEnabled) {
    }

    @JsonInclude(JsonInclude.Include.ALWAYS)
    public record OperatorConfigurationDto(
            String capability,
            String unavailableReason,
            List<String> adminEmails,
            DeploymentPrivacyContactDto privacyContact,
            List<DeploymentSocialLinkDto> socialLinks,
            DeploymentBrandingDto branding,
            IntegrationConfigurationDto integration,
            FirebaseConfigurationDto firebase,
            String updatedAt) {
    }

    public record OperatorConfigurationUpdateDto(
            @NotNull @Size(max = 32)
            List<@NotBlank @Email @Size(max = 254) String> adminEmails,
            @Valid PrivacyContactUpdateDto privacyContact,
            @NotNull @Size(max = 12)
            List<@NotNull @Valid DeploymentSocialLinkDto> socialLinks,
            @NotNull @Valid BrandingUpdateDto branding,
            @Valid IntegrationUpdateDto integration,
            @Valid FirebaseUpdateDto firebase) {
    }

}
