package com.raxim.myscoutee.microservices.transport.chat;

import com.raxim.myscoutee.microservices.transport.common.InternalReadCredentialFilter;

import org.springframework.beans.factory.annotation.Value;
import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;
import org.springframework.context.annotation.Import;
import org.springframework.core.annotation.Order;
import org.springframework.security.config.annotation.web.builders.HttpSecurity;
import org.springframework.security.config.annotation.web.configurers.AbstractHttpConfigurer;
import org.springframework.security.config.http.SessionCreationPolicy;
import org.springframework.security.web.SecurityFilterChain;
import org.springframework.security.web.csrf.CsrfFilter;

/** Explicit import in the chat owner only; no broad component scan. */
@Configuration(proxyBeanMethods = false)
@Import(ChatDirectoryEndpoint.class)
public class ChatDirectoryServerConfiguration {
    // Reviewed service-only CSRF exemption; see ../myscoutee-sonarqube/REVIEWED_FINDINGS.md.
    @SuppressWarnings("java:S4502")
    @Bean @Order(90)
    SecurityFilterChain chatDirectoryReadAccess(HttpSecurity http,
            @Value("${myscoutee.remote.chat-directory.read-token}") String token) throws Exception {
        var filter = new InternalReadCredentialFilter(token, "chat:directory:read");
        return http.securityMatcher(ChatDirectoryProtocol.paths())
                .sessionManagement(session -> session.sessionCreationPolicy(SessionCreationPolicy.STATELESS))
                .csrf(csrf -> csrf.ignoringRequestMatchers(
                        InternalReadCredentialFilter::verifiedServiceRequest))
                .requestCache(AbstractHttpConfigurer::disable)
                .authorizeHttpRequests(rules -> rules
                        .requestMatchers(org.springframework.http.HttpMethod.GET, ChatDirectoryProtocol.paths())
                        .hasAuthority("chat:directory:read").anyRequest().denyAll())
                .addFilterBefore(filter, CsrfFilter.class)
                .exceptionHandling(errors -> errors.accessDeniedHandler((request, response, error) ->
                        InternalReadCredentialFilter.fail(response, 403, "FORBIDDEN")))
                .build();
    }
}
