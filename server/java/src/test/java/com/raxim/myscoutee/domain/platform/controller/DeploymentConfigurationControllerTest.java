package com.raxim.myscoutee.domain.platform.controller;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.when;

import java.util.List;
import org.junit.jupiter.api.Test;
import org.springframework.dao.DataAccessResourceFailureException;
import org.springframework.http.HttpStatus;
import org.springframework.web.server.ResponseStatusException;
import tools.jackson.databind.ObjectMapper;
import tools.jackson.databind.node.ObjectNode;

import com.raxim.myscoutee.domain.platform.document.DeploymentConfiguration;
import com.raxim.myscoutee.domain.platform.dto.DeploymentDtos.FirebasePublicConfigurationDto;
import com.raxim.myscoutee.domain.platform.mapper.OperatorConfigurationMapper;
import com.raxim.myscoutee.domain.platform.service.OperatorConfigurationService;

class DeploymentConfigurationControllerTest {
    private final ObjectMapper mapper = new ObjectMapper();
    private final OperatorConfigurationService service = mock(OperatorConfigurationService.class);
    private final DeploymentConfigurationController controller = new DeploymentConfigurationController(service, mapper);

    @Test
    void deploymentLandingEntry() {
        var row = new DeploymentConfiguration();
        var brand = new DeploymentConfiguration.Branding();
        brand.setProductName("Sample");
        brand.setHomeLabel("Home");
        brand.setRevision(0L);
        brand.setLogoCharacterIndex(0);
        row.setBranding(brand);
        row.setFirebase(new DeploymentConfiguration.Firebase());
        row.setSocialLinks(List.of());
        var projection = new OperatorConfigurationMapper();
        assertThat(mapper.valueToTree(projection.toPublicConfiguration(row)).has("interfaceModeSwitchEnabled")).isFalse();
        row.setInterfaceModeSwitchEnabled(false);
        var config = projection.toPublicConfiguration(row);
        when(service.publicConfiguration()).thenReturn(config);
        ObjectNode expected = mapper.valueToTree(config);
        assertThat(expected.path("interfaceModeSwitchEnabled").toString()).isEqualTo("false");
        for (String raw : new String[]{null, "", "{", "null", "{}",
                """
                {"defaultWorkspaceType":"work","availableWorkspaceTypes":["dating"]}
                """,
                """
                {"defaultWorkspaceType":"work","availableWorkspaceTypes":["work",1]}
                """,
                """
                {"defaultWorkspaceType":"work","availableWorkspaceTypes":"work"}
                """}) {
            assertThat(response(raw)).isEqualTo(expected);
        }
        expected.put("defaultWorkspaceType", "work");
        expected.putArray("availableWorkspaceTypes").add("work").add("dating");
        assertThat(response("""
                {"defaultWorkspaceType":"work","availableWorkspaceTypes":["work","dating"],"apps":{"private":{}}}
                """)).isEqualTo(expected);
    }

    @Test
    void firebaseResponseIsSeparateAndNeverCacheable() {
        var client = new FirebasePublicConfigurationDto(1, "key", "auth", "project", "bucket", "sender", "app", "", "vapid");
        var forbidden = new ResponseStatusException(HttpStatus.FORBIDDEN);
        when(service.publicFirebaseConfiguration()).thenReturn(null, client)
                .thenThrow(new ResponseStatusException(HttpStatus.SERVICE_UNAVAILABLE),
                        new DataAccessResourceFailureException("find"), forbidden);
        var inactive = controller.firebaseConfiguration();
        assertThat(inactive.getStatusCode()).isEqualTo(HttpStatus.NO_CONTENT);
        assertThat(inactive.getBody()).isNull();
        var active = controller.firebaseConfiguration();
        assertThat(active.getStatusCode()).isEqualTo(HttpStatus.OK);
        assertThat(active.getBody()).isSameAs(client);
        var missing = controller.firebaseConfiguration();
        var failed = controller.firebaseConfiguration();
        for (var error : List.of(missing, failed)) {
            assertThat(error.getStatusCode()).isEqualTo(HttpStatus.SERVICE_UNAVAILABLE);
            assertThat(error.getBody()).isNull();
        }
        assertThatThrownBy(controller::firebaseConfiguration).isSameAs(forbidden);
        for (var response : List.of(inactive, active, missing, failed)) {
            assertThat(response.getHeaders().getCacheControl()).isEqualTo("no-store");
            assertThat(response.getHeaders().getFirst("Pragma")).isEqualTo("no-cache");
            assertThat(response.getHeaders().getVary()).isEmpty();
        }
    }

    private ObjectNode response(String raw) {
        var response = controller.configuration(raw);
        assertThat(response.getStatusCode()).isEqualTo(HttpStatus.OK);
        assertThat(response.getHeaders().getCacheControl()).isEqualTo("no-store");
        assertThat(response.getHeaders().getVary()).containsExactly("User-Agent");
        return response.getBody();
    }
}
