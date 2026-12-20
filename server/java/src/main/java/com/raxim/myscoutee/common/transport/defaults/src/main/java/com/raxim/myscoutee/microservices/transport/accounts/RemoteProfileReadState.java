package com.raxim.myscoutee.microservices.transport.accounts;

import java.net.URI;
import java.time.Duration;
import com.raxim.myscoutee.domain.accounts.api.ProfileReadState;
import com.raxim.myscoutee.domain.accounts.dto.AuthDtos.UserMenuCountersDto;
import com.raxim.myscoutee.microservices.transport.common.RemoteReadTransport;
import com.raxim.myscoutee.microservices.transport.security.ActorDelegation;
import io.micrometer.core.instrument.MeterRegistry;
import tools.jackson.core.type.TypeReference;
import tools.jackson.databind.ObjectMapper;

public final class RemoteProfileReadState extends RemoteReadTransport implements ProfileReadState {
    private final ActorDelegation.Signer signer;
    public RemoteProfileReadState(URI origin, String token, boolean allowHttp, Duration connectTimeout,
            Duration requestTimeout, ObjectMapper mapper, MeterRegistry metrics, ActorDelegation.Signer signer) {
        super(origin, token, allowHttp, connectTimeout, requestTimeout, mapper, metrics); this.signer = signer;
    }
    @Override public UserMenuCountersDto queryMenuCounters(String userId) {
        return exchangeDelegated(signer, ProfileReadStateQueries.AUDIENCE, ProfileReadStateQueries.COUNTERS,
                ProfileReadStateQueries.counters(userId), new TypeReference<UserMenuCountersDto>() {},
                "profile-read-state.counters", 1048576, value -> true);
    }

}
