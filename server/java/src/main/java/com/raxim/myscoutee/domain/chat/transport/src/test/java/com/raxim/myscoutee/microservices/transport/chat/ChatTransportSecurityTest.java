package com.raxim.myscoutee.microservices.transport.chat;

import com.raxim.myscoutee.common.config.mongo.MongoSessionMode;
import com.raxim.myscoutee.common.config.mongo.MongoSessionModeContext;
import com.raxim.myscoutee.domain.chat.api.*;
import com.raxim.myscoutee.microservices.transport.common.InternalReadCredentialFilter;
import jakarta.servlet.Filter;
import org.junit.jupiter.api.Test;
import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;
import org.springframework.mock.web.MockHttpServletRequest;
import org.springframework.mock.web.MockHttpServletResponse;
import org.springframework.mock.web.MockServletContext;
import org.springframework.security.config.annotation.web.configuration.EnableWebSecurity;
import org.springframework.test.context.support.TestPropertySourceUtils;
import org.springframework.web.context.support.AnnotationConfigWebApplicationContext;
import tools.jackson.databind.ObjectMapper;

import static org.junit.jupiter.api.Assertions.*;
import static org.mockito.Mockito.mock;

class ChatTransportSecurityTest {
    private static final String DIRECTORY = "d".repeat(43);
    private static final String MEDIA = "m".repeat(43);
    private static final String PRIVACY = "p".repeat(43);

    @Configuration(proxyBeanMethods = false)
    @EnableWebSecurity
    static class Owners {
        @Bean ChatDirectory directory() { return mock(ChatDirectory.class); }
        @Bean ChatMediaVisibility media() { return mock(ChatMediaVisibility.class); }
        @Bean ChatPrivacy privacy() { return mock(ChatPrivacy.class); }
        @Bean ObjectMapper mapper() { return new ObjectMapper(); }
    }

    @Test
    void filterChainsRequireTheScopedCredentialAndMethod() throws Exception {
        try (var context = new AnnotationConfigWebApplicationContext()) {
            context.setServletContext(new MockServletContext());
            TestPropertySourceUtils.addInlinedPropertiesToEnvironment(context,
                    "myscoutee.remote.chat-directory.read-token=" + DIRECTORY,
                    "myscoutee.remote.chat-media.read-token=" + MEDIA,
                    "myscoutee.remote.chat-privacy.command-token=" + PRIVACY);
            context.register(Owners.class, ChatDirectoryServerConfiguration.class,
                    ChatMediaVisibilityServerConfiguration.class, ChatPrivacyServerConfiguration.class);
            context.refresh();
            var chain = context.getBean("springSecurityFilterChain", Filter.class);
            for (var path : ChatDirectoryProtocol.paths()) {
                check(chain, path, "GET", DIRECTORY, 204);
                check(chain, path, "POST", DIRECTORY, 403);
                check(chain, path, "GET", MEDIA, 401);
            }
            check(chain, ChatMediaVisibilityProtocol.PATH, "POST", MEDIA, 204);
            check(chain, ChatMediaVisibilityProtocol.PATH, "GET", MEDIA, 403);
            check(chain, ChatMediaVisibilityProtocol.PATH, "POST", PRIVACY, 401);
            check(chain, ChatPrivacyProtocol.PURGE_USER_CHAT_ACTIVITY, "POST", PRIVACY, 204);
            check(chain, ChatPrivacyProtocol.PURGE_USER_CHAT_ACTIVITY, "GET", PRIVACY, 403);
            check(chain, ChatPrivacyProtocol.PURGE_USER_CHAT_ACTIVITY, "POST", DIRECTORY, 401);
        }
    }

    private static void check(Filter chain, String path, String method, String token, int status) throws Exception {
        var request = new MockHttpServletRequest(method, path);
        request.setServletPath(path);
        request.addHeader("Authorization", "Bearer " + token);
        request.addHeader(InternalReadCredentialFilter.MODE_HEADER, "DEMO");
        var response = new MockHttpServletResponse();
        var previous = MongoSessionModeContext.currentMode();
        chain.doFilter(request, response, (req, res) -> {
            assertTrue(InternalReadCredentialFilter.verifiedServiceRequest(request));
            assertEquals(MongoSessionMode.DEMO, MongoSessionModeContext.currentMode());
            response.setStatus(204);
        });
        assertEquals(previous, MongoSessionModeContext.currentMode());
        assertEquals(status, response.getStatus(), path);
        if (status == 403) {
            assertEquals("{\"code\":\"FORBIDDEN\"}", response.getContentAsString());
            assertEquals("no-store", response.getHeader("Cache-Control"));
        }
    }
}
