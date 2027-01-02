package com.raxim.myscoutee.domain.notifications.service;

import static org.assertj.core.api.Assertions.*;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.Mockito.*;

import com.raxim.myscoutee.common.config.mongo.MongoSessionMode;
import com.raxim.myscoutee.common.config.mongo.MongoSessionModeContext;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.nio.ByteBuffer;
import java.nio.charset.StandardCharsets;
import java.util.concurrent.Flow;
import java.util.ArrayList;
import java.util.List;
import java.util.Queue;
import java.util.ArrayDeque;
import org.junit.jupiter.api.Tag;
import org.junit.jupiter.api.Test;
import tools.jackson.databind.ObjectMapper;

@Tag("standard")
class HuaweiPushDeliveryTest {
    private final HttpClient client = mock(HttpClient.class);
    private final List<HttpRequest> requests = new ArrayList<>();
    private final Queue<String> replies = new ArrayDeque<>();
    private int status = 200;
    private Runnable beforeResponse = () -> {};
    private final HuaweiPushDelivery huawei = new HuaweiPushDelivery("12345", "private&secret", new ObjectMapper(), client);

    @org.junit.jupiter.api.BeforeEach
    @SuppressWarnings("unchecked")
    void setup() throws Exception {
        replies.add("{\"access_token\":\"bearer-1\",\"expires_in\":3600}");
        when(client.send(any(), any())).thenAnswer(call -> {
            requests.add(call.getArgument(0));
            HttpResponse<byte[]> response = mock(HttpResponse.class);
            beforeResponse.run();
            when(response.statusCode()).thenReturn(status);
            when(response.body()).thenReturn(replies.remove().getBytes(java.nio.charset.StandardCharsets.UTF_8));
            return response;
        });
    }

    @Test
    void reusesBearerAndOnlyRejectsConfirmedInvalidTokens() {
        replies.add("{\"code\":\"80000000\"}");
        replies.add(new ObjectMapper().writeValueAsString(java.util.Map.of("code", "80100000",
                "msg", "{\"success\":1,\"failure\":1,\"illegal_tokens\":[\"bad\"]}")));
        replies.add("{\"code\":\"80300007\"}");
        assertThat(huawei.send(List.of("good"), "Title", "Body")).isEmpty();
        assertThat(huawei.send(List.of("good","bad"), "Title", "Body")).containsExactly("bad");
        assertThat(huawei.send(List.of("bad"), "Title", "Body")).containsExactly("bad");
        assertThat(requests).hasSize(4);
        assertThat(requests.getFirst().uri().toString()).isEqualTo("https://oauth-login.cloud.huawei.com/oauth2/v3/token");
        assertThat(requests.getLast().uri().toString()).isEqualTo("https://push-api.cloud.huawei.com/v1/12345/messages:send");
        assertThat(requests.getLast().headers().firstValue("Authorization")).contains("Bearer bearer-1");
    }

    @Test
    void sendsOnlyTheIntendedDeviceNotificationAndEncodesOAuthCredentials() {
        replies.add("{\"code\":\"80000000\"}");
        huawei.send(List.of("phone"), "New message", "Hello, Zoë!");
        assertThat(body(requests.getFirst())).isEqualTo(
                "grant_type=client_credentials&client_id=12345&client_secret=private%26secret");
        var json = new ObjectMapper();
        assertThat(json.readTree(body(requests.getLast()))).isEqualTo(json.readTree("""
                {"validate_only":false,"message":{"token":["phone"],"android":{"notification":{
                  "title":"New message","body":"Hello, Zoë!","click_action":{"type":3},"foreground_show":false
                }}}}
                """));
    }

    private String body(HttpRequest request) {
        var result = HttpResponse.BodySubscribers.ofString(StandardCharsets.UTF_8);
        request.bodyPublisher().orElseThrow().subscribe(new Flow.Subscriber<ByteBuffer>() {
            public void onSubscribe(Flow.Subscription subscription) { result.onSubscribe(subscription); }
            public void onNext(ByteBuffer bytes) { result.onNext(List.of(bytes)); }
            public void onComplete() { result.onComplete(); }
            public void onError(Throwable error) { result.onError(error); }
        });
        return result.getBody().toCompletableFuture().join();
    }

    @Test
    void failuresNeverEchoSecretsOrCountAsAcceptance() {
        replies.add("{\"code\":\"80200001\",\"msg\":\"private&secret\"}");
        assertThatThrownBy(() -> huawei.send(List.of("bad"), "Title", "Body"))
                .hasMessageContaining("80200001").hasMessageNotContaining("secret");
        replies.add("{\"access_token\":\"bearer-2\",\"expires_in\":3600}");
        replies.add("{\"code\":\"80100000\",\"msg\":\"bad\"}");
        assertThatThrownBy(() -> huawei.send(List.of("bad"), "Title", "Body"))
                .hasMessage("Invalid partial Huawei Push Kit response");
        assertThat(requests.getLast().headers().firstValue("Authorization")).contains("Bearer bearer-2");
    }

    @Test
    void demoNeverSendsRealPushEvenWithServerCredentials() {
        MongoSessionModeContext.set(MongoSessionMode.DEMO);
        try {
            assertThat(huawei.available()).isFalse();
            assertThatThrownBy(() -> huawei.send(List.of("token"), "Title", "Body"))
                    .isInstanceOf(IllegalStateException.class);
            verifyNoInteractions(client);
        } finally {
            MongoSessionModeContext.clear();
        }
    }

    @Test
    void malformedReportsCannotRemoveDevices() {
        for (String partial : List.of("{}", "{\"illegal_tokens\":[]}", "{\"illegal_tokens\":[1]}",
                "{\"illegal_tokens\":[\"bad\"],\"failure\":\"1\",\"success\":0}",
                "{\"illegal_tokens\":[\"bad\"],\"failure\":2147483648}",
                "{\"illegal_tokens\":[\"bad\"],\"failure\":2}",
                "{\"illegal_tokens\":[\"bad\"],\"failure\":1,\"success\":1}",
                "{\"illegal_tokens\":[\"other\"],\"failure\":1,\"success\":0}")) {
            replies.add(new ObjectMapper().writeValueAsString(java.util.Map.of("code", "80100000", "msg", partial)));
            assertThatThrownBy(() -> huawei.send(List.of("bad"), "", ""))
                    .hasMessage("Invalid partial Huawei Push Kit response");
        }
        for (String reply : List.of("{\"code\":80300007}", "{\"code\":\"private\"}")) {
            replies.add(reply);
            assertThatThrownBy(() -> huawei.send(List.of("bad"), "", "")).hasMessageEndingWith("unknown");
        }
    }

    @Test
    void invalidGrantsNeverReachThePushEndpoint() {
        replies.clear();
        for (String reply : List.of("not JSON", "{\"access_token\":\"private\",\"expires_in\":2147483648}",
                "{\"access_token\":\"private\"}", "{\"access_token\":\"private\",\"expires_in\":0}",
                "{\"access_token\":\"private\\n\",\"expires_in\":300}", "{\"expires_in\":300}")) {
            replies.add(reply);
            assertThatThrownBy(() -> huawei.send(List.of("bad"), "", "")).hasMessageNotContaining("private");
        }
        assertThat(requests).hasSize(6).allMatch(r -> r.uri().getPath().endsWith("/token"));
        assertThatThrownBy(() -> huawei.send(List.of(), "", "")).isInstanceOf(IllegalArgumentException.class);
        assertThatThrownBy(() -> huawei.send(java.util.Collections.nCopies(501, "bad"), "", ""))
                .isInstanceOf(IllegalArgumentException.class);
        assertThat(new HuaweiPushDelivery("123", " ", new ObjectMapper()).available()).isFalse();
    }

    @Test
    void shortLivedGrantIsRefreshedBeforeAnotherBatch() {
        replies.clear();
        for (String token : List.of("one", "two")) {
            replies.add("{\"access_token\":\"" + token + "\",\"expires_in\":60}");
            replies.add("{\"code\":\"80000000\"}");
            assertThat(huawei.send(List.of("device"), "", "")).isEmpty();
            assertThat(requests.getLast().headers().firstValue("Authorization")).contains("Bearer " + token);
        }
    }

    @Test
    void lateUnauthorizedResponseDoesNotForgetTheRenewedBearer() {
        replies.add("{\"code\":\"80000000\"}");
        huawei.send(List.of("one"), "", "");
        beforeResponse = () -> {
            beforeResponse = () -> {};
            replies.add("{\"code\":\"80200001\"}");
            assertThatThrownBy(() -> huawei.send(List.of("two"), "", "")).hasMessageContaining("80200001");
            replies.add("{\"access_token\":\"new\",\"expires_in\":\"3600\"}");
            replies.add("{\"code\":\"80000000\"}");
            huawei.send(List.of("two"), "", "");
            status = 401;
            replies.add("{}");
        };
        assertThatThrownBy(() -> huawei.send(List.of("one"), "", "")).hasMessageEndingWith("request failed");
        status = 200;
        replies.add("{\"code\":\"80000000\"}");
        huawei.send(List.of("three"), "", "");
        assertThat(requests.getLast().headers().firstValue("Authorization")).contains("Bearer new");
    }

    @Test
    void oauthUnauthorizedAndInterruptedRequestsNeverInvalidateDevices() throws Exception {
        status = 401;
        assertThatThrownBy(() -> huawei.send(List.of("one"), "", "")).hasMessageEndingWith("request failed");
        org.mockito.Mockito.doThrow(new InterruptedException()).when(client).send(any(), any());
        try {
            assertThatThrownBy(() -> huawei.send(List.of("one"), "", "")).hasMessageEndingWith("interrupted");
            assertThat(Thread.currentThread().isInterrupted()).isTrue();
        } finally {
            Thread.interrupted();
        }
    }

    @Test
    void cannotSendUnconfigured() {
        var missing = new HuaweiPushDelivery("", "", new ObjectMapper(), client);
        assertThatThrownBy(() -> missing.send(List.of("token"), "Title", "Body")).isInstanceOf(IllegalStateException.class);
        verifyNoInteractions(client);
    }
}
