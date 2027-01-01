package com.raxim.myscoutee.common.config;

import static org.mockito.Mockito.*;

import com.raxim.myscoutee.domain.chat.websocket.ChatHandshakeInterceptor;
import com.raxim.myscoutee.domain.chat.websocket.ChatWebSocketHandler;
import org.junit.jupiter.api.Test;
import org.springframework.web.socket.config.annotation.WebSocketHandlerRegistration;
import org.springframework.web.socket.config.annotation.WebSocketHandlerRegistry;

@org.junit.jupiter.api.Tag("standard")
class ChatWebSocketConfigTest {
    @Test
    void registersTheDecoratedTransportWithBothInterceptors() {
        var chat = mock(ChatWebSocketHandler.class);
        var access = mock(org.springframework.web.socket.server.HandshakeInterceptor.class);
        when(chat.roomHandshake()).thenReturn(access);
        var interceptor = mock(ChatHandshakeInterceptor.class);
        var transport = mock(org.springframework.web.socket.server.HandshakeInterceptor.class);
        var decorated = mock(org.springframework.web.socket.WebSocketHandler.class);
        var config = new ChatWebSocketConfig(chat, interceptor, "https://app.example");
        config.transportInterceptor(transport);
        config.transportDecorator(handler -> {
            org.junit.jupiter.api.Assertions.assertSame(chat, handler);
            return decorated;
        });
        var registry = mock(WebSocketHandlerRegistry.class);
        var registration = mock(WebSocketHandlerRegistration.class, RETURNS_SELF);
        when(registry.addHandler(decorated, "/activities/chats/ws")).thenReturn(registration);

        config.registerWebSocketHandlers(registry);
        var order = inOrder(registration);
        order.verify(registration).addInterceptors(interceptor);
        order.verify(registration).setAllowedOriginPatterns("https://app.example");
        order.verify(registration).addInterceptors(transport);
        order.verify(registration).addInterceptors(access);
    }

    @Test
    void preservesChatHandlerAndExplicitOriginPolicyWithoutPlatformImplementation() {
        var chat = mock(ChatWebSocketHandler.class);
        var access = mock(org.springframework.web.socket.server.HandshakeInterceptor.class);
        when(chat.roomHandshake()).thenReturn(access);
        var interceptor = mock(ChatHandshakeInterceptor.class);
        var registry = mock(WebSocketHandlerRegistry.class);
        var chatRegistration = mock(WebSocketHandlerRegistration.class, RETURNS_SELF);
        when(registry.addHandler(chat, "/activities/chats/ws")).thenReturn(chatRegistration);

        new ChatWebSocketConfig(chat, interceptor,
                " https://app.example ;http://localhost:18080,,https://app.example https://another.example ")
                .registerWebSocketHandlers(registry);

        for (var registration : new WebSocketHandlerRegistration[]{chatRegistration}) {
            verify(registration).addInterceptors(interceptor);
            verify(registration).addInterceptors(access);
            verify(registration).setAllowedOriginPatterns("https://app.example", "http://localhost:18080", "https://another.example");
        }
        verifyNoMoreInteractions(chatRegistration);
    }
}
