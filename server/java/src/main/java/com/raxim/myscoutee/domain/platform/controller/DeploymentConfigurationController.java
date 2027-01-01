package com.raxim.myscoutee.domain.platform.controller;

import org.springframework.dao.DataAccessException;
import org.springframework.http.CacheControl;
import org.springframework.http.HttpStatus;
import org.springframework.http.ResponseEntity;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.RequestHeader;
import org.springframework.web.bind.annotation.RequestMapping;
import org.springframework.web.bind.annotation.RestController;
import org.springframework.web.server.ResponseStatusException;
import tools.jackson.core.JacksonException;
import tools.jackson.databind.DeserializationFeature;
import tools.jackson.databind.JsonNode;
import tools.jackson.databind.ObjectMapper;
import tools.jackson.databind.node.ObjectNode;

import com.raxim.myscoutee.domain.platform.dto.DeploymentDtos.FirebasePublicConfigurationDto;
import com.raxim.myscoutee.domain.platform.service.OperatorConfigurationService;

@RestController
@RequestMapping("/deployment/configuration")
public class DeploymentConfigurationController {
    private final OperatorConfigurationService service;
    private final ObjectMapper mapper;

    public DeploymentConfigurationController(
            OperatorConfigurationService service, ObjectMapper mapper) {
        this.mapper = mapper;
        this.service = service;
    }

    @GetMapping
    public ResponseEntity<ObjectNode> configuration(
            @RequestHeader(name = "X-MyScoutee-Landing", required = false) String landing) {
        ObjectNode result = mapper.valueToTree(service.publicConfiguration());
        if (landing != null) {
            addWorkspaceTypes(result, landing);
        }
        return ResponseEntity.ok().cacheControl(CacheControl.noStore())
                .varyBy("User-Agent").body(result);
    }

    private void addWorkspaceTypes(ObjectNode result, String landing) {
        JsonNode entry;
        try {
            entry = mapper.reader().with(DeserializationFeature.FAIL_ON_TRAILING_TOKENS)
                    .readTree(landing);
        } catch (JacksonException invalid) {
            return;
        }
        var selected = entry.path("defaultWorkspaceType");
        var available = entry.path("availableWorkspaceTypes");
        if (selected.isString() && available.isArray()
                && available.valueStream().allMatch(JsonNode::isString)
                && available.valueStream().anyMatch(selected::equals)) {
            result.set("defaultWorkspaceType", selected);
            result.set("availableWorkspaceTypes", available);
        }
    }

    @GetMapping("/firebase-config")
    public ResponseEntity<FirebasePublicConfigurationDto>
            firebaseConfiguration() {
        FirebasePublicConfigurationDto configuration = null;
        HttpStatus status;
        try {
            configuration = service.publicFirebaseConfiguration();
            status = configuration == null ? HttpStatus.NO_CONTENT : HttpStatus.OK;
        } catch (ResponseStatusException failure) {
            if (!HttpStatus.SERVICE_UNAVAILABLE.equals(failure.getStatusCode())) {
                throw failure;
            }
            status = HttpStatus.SERVICE_UNAVAILABLE;
        } catch (DataAccessException failure) {
            status = HttpStatus.SERVICE_UNAVAILABLE;
        }
        return ResponseEntity.status(status)
                .cacheControl(CacheControl.noStore())
                .header("Pragma", "no-cache")
                .body(configuration);
    }
}
