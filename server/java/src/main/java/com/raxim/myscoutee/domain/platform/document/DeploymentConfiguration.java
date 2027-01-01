package com.raxim.myscoutee.domain.platform.document;

import org.springframework.data.annotation.Id;
import org.springframework.data.mongodb.core.mapping.Document;

@Document(collection = "deploymentConfigurations")
@lombok.Getter @lombok.Setter
public class DeploymentConfiguration extends DeploymentDocument {
    @Id
    private String id;
    private Boolean interfaceModeSwitchEnabled;
}
