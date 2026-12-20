package com.raxim.myscoutee.microservices.transport.accounts;

import com.raxim.myscoutee.domain.accounts.api.ProfileReadState;
import com.raxim.myscoutee.microservices.transport.security.ActorDelegation;
import jakarta.servlet.http.HttpServletRequest;
import org.springframework.http.ResponseEntity;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RestController;
import tools.jackson.databind.ObjectMapper;

@RestController
public final class ProfileReadStateEndpoint {
    private final ProfileReadState owner;
    private final ActorDelegation.Verifier verifier;
    private final ObjectMapper mapper;
    public ProfileReadStateEndpoint(ProfileReadState owner, ActorDelegation.Verifier verifier, ObjectMapper mapper) {
        this.owner = owner; this.verifier = verifier; this.mapper = mapper;
    }
    @PostMapping(value = ProfileReadStateProtocol.COUNTERS, produces = "application/json")
    public ResponseEntity<?> counters(HttpServletRequest request) throws java.io.IOException {
        return ProfileRequests.counters(request, mapper, verifier, owner::queryMenuCounters);
    }
}
