package com.raxim.myscoutee.domain.platform.controller;

import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RequestBody;
import com.raxim.myscoutee.domain.platform.dto.DeploymentDtos.ConfigurationTestRequestDto;
import com.raxim.myscoutee.domain.platform.dto.DeploymentDtos.ConfigurationTestResultDto;
import com.raxim.myscoutee.domain.platform.api.DeploymentConfigurationManagement;
import jakarta.validation.Valid;

public abstract class DeploymentEndpoints<Details, Update> {
    final DeploymentConfigurationManagement<?, Details, Update> service;

    DeploymentEndpoints(DeploymentConfigurationManagement<?, Details, Update> service) {
        this.service = service;
    }

    @GetMapping
    public Details configuration() {
        return service.configuration();
    }

    @PostMapping("/tests")
    public ConfigurationTestResultDto test(
            @Valid @RequestBody ConfigurationTestRequestDto request) {
        return service.test(request);
    }

    @PostMapping("/firebase/activate")
    public Details activateFirebase() {
        return service.activateFirebase();
    }
}
