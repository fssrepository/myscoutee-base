package com.raxim.myscoutee.microservices.transport.access;

import com.raxim.myscoutee.domain.access.api.AccessPermissions;
import com.raxim.myscoutee.microservices.transport.security.ActorDelegation;
import org.springframework.web.bind.annotation.RestController;
import tools.jackson.databind.ObjectMapper;

@RestController
public final class AccessPermissionsEndpoint extends PermissionEndpoint<AccessPermissions> {
    public AccessPermissionsEndpoint(AccessPermissions owner, ObjectMapper mapper, ActorDelegation.Verifier verifier) {
        super(owner, mapper, verifier);
    }
}
