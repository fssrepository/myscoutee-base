package com.raxim.myscoutee.microservices.transport.notifications;

import com.raxim.myscoutee.domain.notifications.api.RoleNotifications;
import jakarta.servlet.http.HttpServletRequest;
import org.springframework.http.*;
import org.springframework.web.bind.annotation.*;
import tools.jackson.databind.*;

@RestController
public final class RoleNotificationsEndpoint {
    private final RoleNotifications owner;
    private final ObjectMapper mapper;
    public RoleNotificationsEndpoint(RoleNotifications owner, ObjectMapper mapper) {
        this.owner = owner;
        this.mapper = mapper;
    }

    @PostMapping(value = RoleNotificationsProtocol.RELEASE, produces = "application/json")
    public ResponseEntity<?> release(HttpServletRequest request) throws java.io.IOException {
        return RolePublications.publish(request, mapper, RolePublications.Release.class,
                RolePublications::valid, command -> owner.releaseAvailable(command.version()));
    }
}
