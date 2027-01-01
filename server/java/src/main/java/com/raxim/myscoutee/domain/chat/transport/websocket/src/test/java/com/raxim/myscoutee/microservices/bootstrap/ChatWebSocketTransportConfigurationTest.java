package com.raxim.myscoutee.microservices.bootstrap;

import static org.assertj.core.api.Assertions.assertThat;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.ArgumentMatchers.argThat;
import static org.mockito.ArgumentMatchers.same;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.never;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.verifyNoInteractions;
import static org.mockito.Mockito.when;

import com.raxim.myscoutee.microservices.transport.security.ActorDelegation;
import com.raxim.myscoutee.microservices.transport.security.RemotePublicAuthorization;
import java.util.HashMap;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.Tag;
import org.junit.jupiter.api.Test;
import org.springframework.http.HttpStatus;
import org.springframework.http.server.ServerHttpRequest;
import org.springframework.http.server.ServerHttpResponse;
import org.springframework.http.server.ServletServerHttpRequest;
import org.springframework.mock.web.MockHttpServletRequest;
import org.springframework.security.core.Authentication;
import org.springframework.security.core.context.SecurityContextHolder;
import org.springframework.web.socket.CloseStatus;
import org.springframework.web.socket.TextMessage;
import org.springframework.web.socket.WebSocketHandler;
import org.springframework.web.socket.WebSocketSession;
import org.springframework.web.socket.handler.WebSocketSessionDecorator;
import tools.jackson.databind.ObjectMapper;

@Tag("standard")
class ChatWebSocketTransportConfigurationTest {
    private final ChatWebSocketTransportConfiguration config = new ChatWebSocketTransportConfiguration();
    private final RemotePublicAuthorization owner = mock(RemotePublicAuthorization.class);
    private final ActorDelegation.Verifier verifier = mock(ActorDelegation.Verifier.class);
    private final WebSocketHandler handler = mock(WebSocketHandler.class);

    @AfterEach
    void clearAuthentication() {
        SecurityContextHolder.clearContext();
    }

    @Test
    void rejectsUnsupportedRequestsAndMissingDelegationBeforeOpeningASocket() throws Exception {
        var interceptor = config.socketAuthentication(owner, verifier, new ObjectMapper(), "chat");
        var servlet = new ServletServerHttpRequest(new MockHttpServletRequest("GET", "/ws/chat"));
        for (var request : java.util.List.of(mock(ServerHttpRequest.class), servlet)) {
            var response = mock(ServerHttpResponse.class);
            var attributes = new HashMap<String, Object>();
            assertThat(interceptor.beforeHandshake(request, response, handler, attributes)).isFalse();
            verify(response).setStatusCode(HttpStatus.UNAUTHORIZED);
            assertThat(attributes).isEmpty();
        }
        verifyNoInteractions(owner, verifier, handler);
    }

    @Test
    void preservesTheAuthenticatedSessionAcrossCallbacksAndClosesBeforeRelayingAnUnauthorizedFrame() throws Exception {
        var auth = mock(Authentication.class);
        when(auth.isAuthenticated()).thenReturn(true);
        when(auth.getPrincipal()).thenReturn(mock(ActorDelegation.VerifiedPrincipal.class));
        SecurityContextHolder.getContext().setAuthentication(auth);
        var interceptor = config.socketAuthentication(owner, verifier, new ObjectMapper(), "chat");
        var source = new MockHttpServletRequest("GET", "/ws/chat");
        source.setQueryString("chatId=room");
        var request = new ServletServerHttpRequest(source);
        var response = mock(ServerHttpResponse.class);
        var attributes = new HashMap<String, Object>();
        assertThat(interceptor.beforeHandshake(request, response, handler, attributes)).isTrue();
        interceptor.afterHandshake(request, response, handler, null);
        SecurityContextHolder.clearContext();

        var socket = mock(WebSocketSession.class);
        when(socket.getAttributes()).thenReturn(attributes);
        var decorated = config.socketHandler().decorate(handler);
        decorated.afterConnectionEstablished(socket);
        var first = new TextMessage("first");
        decorated.handleMessage(socket, first);
        verify(handler).afterConnectionEstablished(argThat(session -> session.getPrincipal() == auth
                && WebSocketSessionDecorator.unwrap(session) == socket));
        verify(handler).handleMessage(argThat(session -> session.getPrincipal() == auth), same(first));
        verify(socket, never()).close(any(CloseStatus.class));

        when(auth.getPrincipal()).thenReturn("expired");
        var denied = new TextMessage("denied");
        decorated.handleMessage(socket, denied);
        verify(socket).close(CloseStatus.POLICY_VIOLATION);
        verify(handler, never()).handleMessage(any(), same(denied));
        var error = new IllegalStateException("closed");
        decorated.handleTransportError(socket, error);
        decorated.afterConnectionClosed(socket, CloseStatus.POLICY_VIOLATION);
        verify(handler).handleTransportError(argThat(session -> session.getPrincipal() == auth), same(error));
        verify(handler).afterConnectionClosed(argThat(session -> session.getPrincipal() == auth
                && WebSocketSessionDecorator.unwrap(session) == socket), same(CloseStatus.POLICY_VIOLATION));
        verifyNoInteractions(owner, verifier);
    }
}
