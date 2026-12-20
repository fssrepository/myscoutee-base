package com.raxim.myscoutee.microservices.transport.accounts;

import com.raxim.myscoutee.domain.accounts.api.SelectedProfile;
import com.raxim.myscoutee.microservices.transport.common.ReadQueryBodies;
import com.raxim.myscoutee.microservices.transport.security.ActorDelegation;
import com.raxim.myscoutee.microservices.transport.security.DelegatedRequestBodies;
import jakarta.servlet.http.HttpServletRequest;
import org.springframework.http.CacheControl;
import org.springframework.http.ResponseEntity;
import org.springframework.security.access.AccessDeniedException;
import tools.jackson.databind.ObjectMapper;

final class ProfileRequests {
    private ProfileRequests() {}

    static ResponseEntity<?> selected(HttpServletRequest request, ObjectMapper mapper,
            ActorDelegation.Verifier verifier, SelectedProfile owner) throws java.io.IOException {
        try {
            var verified = DelegatedRequestBodies.read(request, mapper, verifier, SelectedProfileQueries.AUDIENCE,
                    SelectedProfileQueries.PATH, SelectedProfileQueries.Query.class, SelectedProfileQueries.MAX_REQUEST_BYTES);
            if (!SelectedProfileQueries.valid(verified.value())) throw new ReadQueryBodies.RejectedQuery(400, "INVALID_REQUEST");
            var selected = verified.call(() -> owner.resolveSelectedIdentity(verified.value().requestedUserId()));
            if (selected != null && !selected.equals(verified.principal().getProfileIdentity())) throw new AccessDeniedException("Actor mismatch");
            return response(200, new SelectedProfileQueries.Result(true, selected));
        } catch (AccessDeniedException denied) { return response(403, new SelectedProfileQueries.Error("INVALID_DELEGATION")); }
        catch (ReadQueryBodies.RejectedQuery invalid) { return response(invalid.status(), new SelectedProfileQueries.Error(invalid.code())); }
        catch (RuntimeException unavailable) { return response(503, new SelectedProfileQueries.Error("PROFILE_SELECTION_UNAVAILABLE")); }
    }

    static ResponseEntity<?> counters(HttpServletRequest request, ObjectMapper mapper,
            ActorDelegation.Verifier verifier, java.util.function.Function<String, ?> query) throws java.io.IOException {
        try {
            var verified = DelegatedRequestBodies.read(request, mapper, verifier, ProfileReadStateQueries.AUDIENCE,
                    ProfileReadStateQueries.COUNTERS, ProfileReadStateQueries.CounterQuery.class, 16384);
            if (!ProfileReadStateQueries.valid(verified.value())) throw new ReadQueryBodies.RejectedQuery(400, "INVALID_REQUEST");
            return response(200, java.util.Objects.requireNonNull(verified.call(() -> query.apply(verified.value().userId()))));
        } catch (AccessDeniedException denied) { return response(403, new ProfileReadStateQueries.Error("INVALID_DELEGATION")); }
        catch (ReadQueryBodies.RejectedQuery invalid) { return response(invalid.status(), new ProfileReadStateQueries.Error(invalid.code())); }
        catch (RuntimeException unavailable) { return response(503, new ProfileReadStateQueries.Error("PROFILE_READ_STATE_UNAVAILABLE")); }
    }

    private static ResponseEntity<?> response(int status, Object body) {
        return ResponseEntity.status(status).cacheControl(CacheControl.noStore()).body(body);
    }
}
