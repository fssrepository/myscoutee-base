package com.raxim.myscoutee.microservices.transport.accounts;

import com.raxim.myscoutee.domain.accounts.api.SelectedProfile;
import com.raxim.myscoutee.microservices.transport.security.ActorDelegation;
import jakarta.servlet.http.HttpServletRequest;
import org.springframework.http.ResponseEntity;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RestController;
import tools.jackson.databind.ObjectMapper;

@RestController
public final class SelectedProfileEndpoint {
    private final SelectedProfile owner;
    private final ActorDelegation.Verifier verifier;
    private final ObjectMapper mapper;
    public SelectedProfileEndpoint(SelectedProfile owner, ActorDelegation.Verifier verifier, ObjectMapper mapper) {
        this.owner = owner; this.verifier = verifier; this.mapper = mapper;
    }
    @PostMapping(value = SelectedProfileProtocol.PATH, produces = "application/json")
    public ResponseEntity<?> selected(HttpServletRequest request) throws java.io.IOException {
        return ProfileRequests.selected(request, mapper, verifier, owner);
    }
}
