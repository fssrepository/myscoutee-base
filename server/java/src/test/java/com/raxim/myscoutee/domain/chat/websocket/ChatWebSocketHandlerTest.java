package com.raxim.myscoutee.domain.chat.websocket;

import static org.assertj.core.api.Assertions.assertThat;
import static org.mockito.Mockito.*;

import com.raxim.myscoutee.common.config.mongo.MongoSessionMode;
import com.raxim.myscoutee.common.config.mongo.MongoSessionModeContext;
import com.raxim.myscoutee.domain.accounts.api.AuthenticatedActor;
import com.raxim.myscoutee.domain.accounts.dto.ProfileIdentityDto;
import com.raxim.myscoutee.domain.chat.api.ChatSocketActions;
import com.raxim.myscoutee.domain.chat.dto.ChatMessageDtos.ChatMessageDto;
import com.raxim.myscoutee.domain.chat.service.ChatCallSignalingService;
import com.raxim.myscoutee.domain.chat.service.ChatWebSocketSessionRegistry;
import com.raxim.myscoutee.domain.platform.api.AuthenticationMode;
import java.io.IOException;
import java.net.URI;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import org.junit.jupiter.api.Test;
import org.mockito.ArgumentCaptor;
import org.springframework.http.HttpHeaders;
import org.springframework.http.HttpStatus;
import org.springframework.http.server.ServerHttpRequest;
import org.springframework.http.server.ServerHttpResponse;
import org.springframework.security.core.Authentication;
import org.springframework.security.core.context.SecurityContextHolder;
import org.springframework.web.server.ResponseStatusException;
import org.springframework.web.socket.CloseStatus;
import org.springframework.web.socket.TextMessage;
import org.springframework.web.socket.WebSocketSession;
import tools.jackson.databind.ObjectMapper;

class ChatWebSocketHandlerTest {
    private final ObjectMapper json = new ObjectMapper();
    private final ChatSocketActions actions = mock(ChatSocketActions.class);
    private final ChatWebSocketSessionRegistry registry = mock(ChatWebSocketSessionRegistry.class);
    private final AuthenticationMode config = mock(AuthenticationMode.class);
    private final ChatCallSignalingService calls = mock(ChatCallSignalingService.class);
    private final ChatWebSocketHandler handler = new ChatWebSocketHandler(json, actions, registry, config, calls);
    private final WebSocketSession session = mock(WebSocketSession.class);
    private final Map<String, Object> attrs = new HashMap<>(Map.of("userId", "viewer", "chatId", "room"));

    ChatWebSocketHandlerTest() {
        when(session.getAttributes()).thenReturn(attrs);
        when(session.isOpen()).thenReturn(true);
    }

    private void receive(String payload) throws Exception {
        handler.handleTextMessage(session, new TextMessage(payload));
    }

    @Test
    void handshakeDecodesIdsAndSeparatesRoomAndAdminNotifications() {
        var request = mock(ServerHttpRequest.class);
        var response = mock(ServerHttpResponse.class);
        var interceptor = new ChatHandshakeInterceptor();
        var headers = new HttpHeaders();
        when(request.getHeaders()).thenReturn(headers);
        attrs.clear();
        when(request.getURI()).thenReturn(URI.create("/activities/chats/ws"));
        assertThat(interceptor.beforeHandshake(request, response, handler, attrs)).isFalse();
        when(request.getURI()).thenReturn(URI.create("urn:invalid"));
        assertThat(interceptor.beforeHandshake(request, response, handler, attrs)).isFalse();
        when(request.getURI()).thenReturn(URI.create("/activities/chats/ws?chatId=x;y"));
        assertThat(interceptor.beforeHandshake(request, response, handler, attrs)).isFalse();
        verify(response, times(3)).setStatusCode(HttpStatus.BAD_REQUEST);
        headers.set("X-App-Session-Kind", "demo");
        when(request.getURI()).thenReturn(URI.create("/activities/chats/ws?chatId=%20event%3Aone+two%20&chatId=other&userId=%20viewer"));
        assertThat(interceptor.beforeHandshake(request, response, handler, attrs)).isTrue();
        assertThat(attrs).containsEntry("chatId", "event:one+two").containsEntry("userId", "viewer")
                .containsEntry(ChatHandshakeInterceptor.SESSION_KIND_ATTRIBUTE, "demo");
        attrs.clear();
        when(request.getURI()).thenReturn(URI.create("/activities/chats/ws?chatId=only"));
        assertThat(interceptor.beforeHandshake(request, response, handler, attrs)).isTrue();
        assertThat(attrs).doesNotContainKey("userId");
        attrs.clear();
        when(request.getURI()).thenReturn(URI.create("/admin/notifications/ws?sessionKind=real&userId=admin"));
        assertThat(interceptor.beforeHandshake(request, response, handler, attrs)).isTrue();
        assertThat(attrs).containsExactlyInAnyOrderEntriesOf(Map.of(
                ChatHandshakeInterceptor.SESSION_KIND_ATTRIBUTE, "real", "userId", "admin"));
        attrs.clear();
        headers.clear();
        when(request.getURI()).thenReturn(URI.create("/admin/notifications/ws"));
        assertThat(interceptor.beforeHandshake(request, response, handler, attrs)).isTrue();
        assertThat(attrs).isEmpty();
        interceptor.afterHandshake(request, response, handler, null);
    }

    @Test
    void roomAccessAndUpgradeAreCheckedInTheAuthenticatedSessionBeforeRegistration() throws Exception {
        var access = handler.roomHandshake();
        var request = mock(ServerHttpRequest.class);
        var response = mock(ServerHttpResponse.class);
        var headers = new HttpHeaders();
        when(request.getHeaders()).thenReturn(headers);
        when(config.isFirebaseEnabled()).thenReturn(true);
        assertThat(access.beforeHandshake(request, response, handler, attrs)).isFalse();
        verify(response).setStatusCode(HttpStatus.UNAUTHORIZED);

        var auth = mock(Authentication.class);
        var principal = mock(AuthenticatedActor.class);
        when(request.getPrincipal()).thenReturn(auth);
        when(auth.getPrincipal()).thenReturn(principal);
        when(principal.getUserId()).thenReturn("owner");
        attrs.put(ChatHandshakeInterceptor.SESSION_KIND_ATTRIBUTE, "demo");
        when(actions.hasChatAccess("room", "owner"))
                .thenReturn(false)
                .thenThrow(new org.springframework.dao.DataAccessResourceFailureException("offline"))
                .thenThrow(new ResponseStatusException(HttpStatus.FORBIDDEN))
                .thenAnswer(call -> {
                    assertThat(MongoSessionModeContext.currentMode()).isEqualTo(MongoSessionMode.DEMO);
                    return true;
                });
        for (var status : List.of(HttpStatus.NOT_FOUND, HttpStatus.SERVICE_UNAVAILABLE,
                HttpStatus.FORBIDDEN, HttpStatus.UPGRADE_REQUIRED)) {
            assertThat(access.beforeHandshake(request, response, handler, attrs)).isFalse();
            verify(response).setStatusCode(status);
            assertThat(MongoSessionModeContext.currentMode()).isEqualTo(MongoSessionMode.REAL);
        }
        headers.setUpgrade("WebSocket");
        assertThat(access.beforeHandshake(request, response, handler, attrs)).isFalse();
        verify(response, times(2)).setStatusCode(HttpStatus.UPGRADE_REQUIRED);
        headers.setConnection(List.of("keep-alive", "Upgrade"));
        assertThat(access.beforeHandshake(request, response, handler, attrs)).isTrue();
        access.afterHandshake(request, response, handler, null);
        assertThat(MongoSessionModeContext.currentMode()).isEqualTo(MongoSessionMode.REAL);
        verifyNoInteractions(registry);
    }

    @Test
    void registrationUsesAuthenticatedProfileAndRestoresContext() throws Exception {
        doCallRealMethod().when(actions).authorizedSocketActor(anyString(), anyString());
        when(config.isFirebaseEnabled()).thenReturn(true);
        attrs.put(ChatHandshakeInterceptor.SESSION_KIND_ATTRIBUTE, "real");
        var auth = mock(Authentication.class);
        var principal = mock(AuthenticatedActor.class);
        var previous = SecurityContextHolder.getContext();
        handler.afterConnectionEstablished(session);
        when(session.getPrincipal()).thenReturn(auth);
        when(auth.getPrincipal()).thenReturn("anonymous");
        handler.afterConnectionEstablished(session);
        when(auth.getPrincipal()).thenReturn(principal);
        handler.afterConnectionEstablished(session);
        when(principal.getUserId()).thenReturn(" account ");
        when(principal.getProfileIdentity()).thenReturn(new ProfileIdentityDto(" ", null, null));
        handler.afterConnectionEstablished(session);
        verify(actions).hasChatAccess("room", "account");
        when(principal.getProfileIdentity()).thenReturn(new ProfileIdentityDto(" profile ", "account", null));
        attrs.put(ChatHandshakeInterceptor.SESSION_KIND_ATTRIBUTE, "demo");
        when(actions.hasChatAccess("room", "profile")).thenAnswer(c -> {
            assertThat(MongoSessionModeContext.currentMode()).isEqualTo(MongoSessionMode.DEMO);
            assertThat(SecurityContextHolder.getContext().getAuthentication()).isSameAs(auth);
            return true;
        });
        handler.afterConnectionEstablished(session);
        verify(registry).register("room", "profile", session);
        verify(session).setTextMessageSizeLimit(65536);
        assertThat(SecurityContextHolder.getContext()).isSameAs(previous);
        assertThat(MongoSessionModeContext.currentMode()).isEqualTo(MongoSessionMode.REAL);
        attrs.remove("chatId");
        handler.afterConnectionEstablished(session);
        receive("{}");
        verify(session, times(5)).close(CloseStatus.NOT_ACCEPTABLE);
    }

    @Test
    void registersTheAccountThatOwnsTheRoomWithoutChangingTheSelectedProfile() throws Exception {
        when(actions.authorizedSocketActor("room", "viewer")).thenReturn("owner");
        handler.afterConnectionEstablished(session);
        verify(registry).register("room", "owner", session);
        receive("""
                {"type":"typing","typing":true}
                """);
        verify(actions).sendTypingSignal("room", "viewer", true);
    }

    @Test
    void forwardsOnlyRecognizedUpdatesAndAcknowledgesTheStoredMessage() throws Exception {
        var saved = mock(ChatMessageDto.class);
        when(actions.sendMessage(anyString(), anyString(), any(), any(), any(), any())).thenReturn(saved);
        receive("{}");
        receive("null");
        receive("""
                {"type":"message","attachments":[]}
                """);
        receive("""
                {"type":"unknown","text":"ignored"}
                """);
        verifyNoInteractions(actions);
        receive("""
                {"type":"typing","typing":true}
                """);
        receive("""
                {"type":" READ ","messageIds":["m"]}
                """);
        verify(actions).sendTypingSignal("room", "viewer", true);
        verify(actions).markMessagesRead("room", "viewer", List.of("m"));
        for (String action : List.of("edit", "delete", "pin", "reaction", "attachments")) {
            receive(json.writeValueAsString(Map.of("type", action, "messageId", "m", "text", "body",
                    "pinned", true, "emoji", "yes", "attachments", List.of())));
        }
        verify(actions).editMessage("room", "viewer", "m", "body");
        verify(actions).deleteMessage("room", "viewer", "m");
        verify(actions).pinMessage("room", "viewer", "m", true);
        verify(actions).reactToMessage("room", "viewer", "m", "yes");
        verify(actions).updateMessageAttachments("room", "viewer", "m", List.of());
        receive("""
                {"type":"","text":"hello","clientId":"key"}
                """);
        receive("""
                {"attachments":[{"type":"image","title":"Photo"}]}
                """);
        verify(actions).sendMessage("room", "viewer", "hello", "key", null, null);
        verify(registry, times(2)).sendAck(session, "room", saved);
        verify(registry, times(7)).sendAck(eq(session), eq("room"), any());
    }

    @Test
    void errorFramesKeepRequestIdsButNeverExposeInternalFailures() throws Exception {
        receive("{");
        receive("[]");
        var statuses = List.of(HttpStatus.BAD_REQUEST, HttpStatus.FORBIDDEN, HttpStatus.NOT_FOUND, HttpStatus.SERVICE_UNAVAILABLE);
        for (var code : statuses) {
            when(actions.deleteMessage("room", "viewer", code.name())).thenThrow(new ResponseStatusException(code, "internal"));
            receive(json.writeValueAsString(Map.of("type", "delete", "messageId", code.name(), "clientId", "client")));
        }
        when(actions.deleteMessage("room", "viewer", "other")).thenThrow(new IllegalStateException("internal"));
        receive("""
                {"type":"delete","messageId":"other","clientId":"client"}
                """);
        var capture = ArgumentCaptor.forClass(Object.class);
        verify(registry, times(7)).sendEvent(eq(session), capture.capture());
        verify(session, never()).sendMessage(any());
        var expected = List.of("Invalid chat request.", "Invalid chat request.", "Invalid chat request.",
                "Authenticated user is not allowed to change messages in this chat.", "Message not found.",
                "Unable to store chat update.", "Unable to store chat update.");
        for (int i = 0; i < expected.size(); i++) {
            var frame = json.readTree(json.writeValueAsString(capture.getAllValues().get(i)));
            assertThat(frame.path("type").asText()).isEqualTo("error");
            assertThat(frame.path("error").asText()).isEqualTo(expected.get(i));
            if (i >= 2) {
                assertThat(frame.path("clientId").asText()).isEqualTo("client");
                assertThat(frame.path("messageId").asText()).isEqualTo(i == 6 ? "other" : statuses.get(i - 2).name());
            }
        }
        doThrow(new IOException("closed")).when(registry).sendEvent(eq(session), any());
        receive("{");
        when(session.isOpen()).thenReturn(false);
        receive("{");
    }

    @Test
    void callVideoAcceptsOnlyBooleanOrNull() throws Exception {
        receive("""
                {"type":"call","call":{"action":"join","video":"true"}}
                """);
        verifyNoInteractions(calls);
        verify(registry).sendEvent(session, Map.of("type", "call", "chatId", "room", "kind", "error", "error", "Chat call request failed."));
        receive("""
                {"type":"call","call":{"action":"join","video":true}}
                """);
        receive("""
                {"type":"call","call":{"action":"join","video":null}}
                """);
        verify(calls).handle(eq(session), eq("room"), eq("viewer"), argThat(r -> Boolean.TRUE.equals(r.video())));
        verify(calls).handle(eq(session), eq("room"), eq("viewer"), argThat(r -> r.video() == null));
    }

    @Test
    void callsHaveSeparateErrorsAndCleanupOnTransportLoss() throws Exception {
        when(config.isFirebaseEnabled()).thenReturn(true);
        attrs.put(ChatHandshakeInterceptor.SESSION_KIND_ATTRIBUTE, "demo");
        receive("""
                {"type":" CALL ","call":{"action":"configuration"}}
                """);
        verify(calls).handle(eq(session), eq("room"), eq("viewer"), argThat(r -> r.action().equals("configuration")));
        receive(json.writeValueAsString(Map.of("type", "call", "call", Map.of("data", "x".repeat(65536)))));
        verify(registry).sendEvent(session, Map.of("type", "call", "chatId", "room", "kind", "error", "error", "Chat call request failed."));
        attrs.remove("userId");
        receive("{}");
        handler.handleTransportError(session, new IOException());
        verify(session).close(CloseStatus.SERVER_ERROR);
        when(session.isOpen()).thenReturn(false);
        handler.handleTransportError(session, new IOException());
        handler.afterConnectionClosed(session, CloseStatus.NORMAL);
        verify(calls, times(3)).disconnected(session);
        verify(registry, times(3)).unregister(session);
    }
}
