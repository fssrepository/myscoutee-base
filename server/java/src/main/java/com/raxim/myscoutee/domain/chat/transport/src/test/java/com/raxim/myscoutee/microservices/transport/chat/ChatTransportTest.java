package com.raxim.myscoutee.microservices.transport.chat;

import com.raxim.myscoutee.common.config.mongo.MongoSessionMode;
import com.raxim.myscoutee.common.config.mongo.MongoSessionModeContext;
import com.raxim.myscoutee.domain.chat.api.*;
import com.raxim.myscoutee.domain.chat.dto.*;
import com.raxim.myscoutee.domain.platform.api.JobGroupContext;
import com.raxim.myscoutee.microservices.transport.common.InternalReadCredentialFilter;
import com.raxim.myscoutee.microservices.transport.common.ProtocolFields;
import com.raxim.myscoutee.microservices.transport.common.RemoteReadTransport.RemoteReadException;
import com.raxim.myscoutee.microservices.transport.security.ActorDelegation;
import io.micrometer.core.instrument.simple.SimpleMeterRegistry;
import java.net.URI;
import java.net.http.*;
import java.time.Duration;
import java.util.*;
import java.util.concurrent.CompletableFuture;
import org.junit.jupiter.api.*;
import org.mockito.MockedStatic;
import org.springframework.http.HttpStatus;
import org.springframework.http.ResponseEntity;
import org.springframework.mock.web.MockHttpServletRequest;
import org.springframework.security.core.context.SecurityContextHolder;
import org.springframework.web.server.ResponseStatusException;
import tools.jackson.core.type.TypeReference;
import tools.jackson.databind.ObjectMapper;

import static com.raxim.myscoutee.microservices.transport.chat.ChatQueriesProtocol.*;
import static org.junit.jupiter.api.Assertions.*;
import static org.mockito.Mockito.*;

class ChatTransportTest {
    private static final URI ORIGIN = URI.create("https://chat.test");
    private static final String TOKEN = "x".repeat(43);
    private static final Duration TIMEOUT = Duration.ofSeconds(2);
    private final ObjectMapper mapper = new ObjectMapper();
    private final SimpleMeterRegistry metrics = new SimpleMeterRegistry();
    private final List<HttpRequest> requests = new ArrayList<>();
    private final Queue<HttpResponse<byte[]>> replies = new ArrayDeque<>();
    private MockedStatic<HttpClient> clients;

    @BeforeEach
    void stubHttp() {
        var http = mock(HttpClient.class);
        var builder = mock(HttpClient.Builder.class, RETURNS_SELF);
        when(builder.build()).thenReturn(http);
        when(http.<byte[]>sendAsync(any(), any())).thenAnswer(call -> {
            requests.add(call.getArgument(0));
            return CompletableFuture.completedFuture(replies.remove());
        });
        clients = mockStatic(HttpClient.class);
        clients.when(HttpClient::newBuilder).thenReturn(builder);
    }

    @AfterEach
    void cleanup() {
        clients.close();
        metrics.close();
        MongoSessionModeContext.clear();
        assertTrue(replies.isEmpty());
    }

    @SuppressWarnings("unchecked")
    private void reply(int status, Object body) {
        HttpResponse<byte[]> response = mock(HttpResponse.class);
        when(response.statusCode()).thenReturn(status);
        when(response.headers()).thenReturn(HttpHeaders.of(
                Map.of("Content-Type", List.of("application/json")), (key, value) -> true));
        when(response.body()).thenReturn(mapper.writeValueAsBytes(body));
        replies.add(response);
    }

    private MockHttpServletRequest request(String path, Object body) {
        var request = new MockHttpServletRequest("POST", path);
        request.setContentType("application/json");
        request.setContent(mapper.writeValueAsBytes(body));
        return request;
    }

    private static void error(ResponseEntity<?> response, int status, Object body) {
        assertEquals(status, response.getStatusCode().value());
        assertEquals("no-store", response.getHeaders().getCacheControl());
        assertEquals(body, response.getBody());
    }

    @Test
    void directoryKeepsOwnersModesAndMissingValuesDistinct() {
        var owner = mock(ChatDirectory.class);
        var endpoint = new ChatDirectoryEndpoint(owner);
        var id = "chat?é";
        var user = "owner +/&";
        var entry = new ChatDirectoryEntryDto(1, "Room", id, "o", user, "supportCase",
                "group", List.of(user), new ChatSupportStatusDto("open"));
        var other = new ChatDirectoryEntryDto(null, null, id, null, null, null, null, null, null);
        doReturn(Optional.of(entry)).when(owner).findByOwnerUserIdAndChatId(user, id);
        doReturn(List.of(entry, other)).when(owner).findByChatId(id);
        when(owner.supportCaseCounts(null)).thenReturn(Map.of("open", 2));
        when(owner.unreadVersion(user)).thenReturn("v1");
        try (var client = new ChatDirectoryClientConfiguration()
                .remoteChatDirectory(ORIGIN, TOKEN, false, TIMEOUT, TIMEOUT, mapper, metrics)) {
            reply(200, endpoint.entry(user, id).getBody());
            assertEquals(Optional.of(entry), client.findByOwnerUserIdAndChatId(user, id));
            assertEquals("ownerId=owner+%2B%2F%26&chatId=chat%3F%C3%A9", requests.getFirst().uri().getRawQuery());
            assertEquals("REAL", requests.getFirst().headers().firstValue(InternalReadCredentialFilter.MODE_HEADER).orElseThrow());
            MongoSessionModeContext.set(MongoSessionMode.DEMO);
            reply(200, endpoint.entries(id).getBody());
            assertEquals(List.of(entry, other), client.findByChatId(id));
            assertEquals("DEMO", requests.getLast().headers().firstValue(InternalReadCredentialFilter.MODE_HEADER).orElseThrow());
            reply(200, endpoint.unread(user).getBody());
            assertEquals("v1", client.unreadVersion(user));
            reply(200, endpoint.counts(null).getBody());
            assertEquals(Map.of("open", 2), client.supportCaseCounts(null));
            assertNull(requests.getLast().uri().getRawQuery());
            assertArrayEquals(ChatDirectoryProtocol.paths(), requests.stream().map(r -> r.uri().getPath()).toArray());
            reply(200, endpoint.counts("").getBody());
            assertTrue(client.supportCaseCounts("").isEmpty());
            assertEquals("baseGroupId=", requests.getLast().uri().getRawQuery());
            var missing = endpoint.entry("missing", id);
            error(missing, 404, new ChatDirectoryProtocol.Error("NOT_FOUND"));
            reply(404, missing.getBody());
            assertTrue(client.findByOwnerUserIdAndChatId("missing", id).isEmpty());
            reply(404, Map.of("code", "OTHER"));
            assertThrows(RemoteReadException.class, () -> client.findByOwnerUserIdAndChatId(user, id));
            reply(503, missing.getBody());
            assertThrows(RemoteReadException.class, () -> client.findByOwnerUserIdAndChatId(user, id));
            reply(200, null);
            assertThrows(RemoteReadException.class, () -> client.findByChatId(id));
            reply(200, Collections.singletonList(null));
            assertThrows(RemoteReadException.class, () -> client.findByChatId(id));
            for (Integer count : Arrays.asList(null, -1)) {
                reply(200, Collections.singletonMap("open", count));
                assertThrows(RemoteReadException.class, () -> client.supportCaseCounts(null));
            }
            String longId = "x".repeat(513);
            assertThrows(IllegalArgumentException.class, () -> client.unreadVersion(longId));
            error(endpoint.entry(longId, id), 400, new ChatDirectoryProtocol.Error("INVALID_REQUEST"));
            verify(owner, never()).findByOwnerUserIdAndChatId(longId, id);
            when(owner.unreadVersion("offline")).thenThrow(IllegalStateException.class);
            error(endpoint.unread("offline"), 503, new ChatDirectoryProtocol.Error("CHAT_DIRECTORY_UNAVAILABLE"));
        }
    }

    @Test
    void mediaValidatesUrlsAndRejectsMissingResults() throws Exception {
        var owner = mock(ChatMediaVisibility.class);
        var endpoint = new ChatMediaVisibilityEndpoint(owner, mapper);
        var path = ChatMediaVisibilityProtocol.PATH;
        var urls = List.of("media/a", "media/b");
        var messages = List.of(new ChatMessageMediaVisibilityDto("room", null));
        when(owner.messages(urls)).thenReturn(messages).thenThrow(IllegalStateException.class);
        try (var client = new ChatMediaVisibilityClientConfiguration()
                .remoteChatMediaVisibility(ORIGIN, TOKEN, false, TIMEOUT, TIMEOUT, mapper, metrics)) {
            var body = Map.of("urls", urls);
            reply(200, endpoint.messages(request(path, body)).getBody());
            assertEquals(messages, client.messages(urls));
            assertEquals(path, requests.getFirst().uri().getPath());
            assertEquals("POST", requests.getFirst().method());
            reply(200, Collections.singletonList(null));
            assertThrows(RemoteReadException.class, () -> client.messages(urls));
            assertThrows(IllegalArgumentException.class, () -> client.messages(List.of()));
            error(endpoint.messages(request(path, Map.of("urls", List.of(1)))), 400,
                    new ChatMediaVisibilityProtocol.Error("INVALID_REQUEST"));
            error(endpoint.messages(request(path, body)), 503,
                    new ChatMediaVisibilityProtocol.Error("CHAT_VISIBILITY_UNAVAILABLE"));
        }
    }

    @Test
    void purgeRestoresScopeAndRequiresConfirmationWithoutRetry() throws Exception {
        var owner = mock(ChatPrivacy.class);
        var endpoint = new ChatPrivacyEndpoint(owner, mapper);
        var path = ChatPrivacyProtocol.PURGE_USER_CHAT_ACTIVITY;
        assertArrayEquals(new String[]{path}, ChatPrivacyProtocol.paths());
        var command = new ProtocolFields.UserCommand(new ProtocolFields.JobScope(true, "g"), "u");
        doAnswer(call -> {
            assertEquals("g", JobGroupContext.groupId());
            return null;
        }).doThrow(IllegalStateException.class).when(owner).purgeUserChatActivity("u");
        error(endpoint.purgeUserChatActivity(request(path, Map.of())), 400, new ProtocolFields.Error("INVALID_REQUEST"));
        verifyNoInteractions(owner);
        try (var client = new ChatPrivacyClientConfiguration()
                .remoteChatPrivacy(ORIGIN, TOKEN, false, TIMEOUT, TIMEOUT, mapper, metrics)) {
            reply(200, endpoint.purgeUserChatActivity(request(path, command)).getBody());
            assertFalse(JobGroupContext.isActive());
            JobGroupContext.run("g", () -> client.purgeUserChatActivity("u"));
            assertEquals(path, requests.getFirst().uri().getPath());
            error(endpoint.purgeUserChatActivity(request(path, command)), 503, new ProtocolFields.Error("PURGE_OUTCOME_UNKNOWN"));
            assertFalse(JobGroupContext.isActive());
            assertThrows(IllegalArgumentException.class, () -> client.purgeUserChatActivity(" "));
            reply(200, new ProtocolFields.Receipt(false));
            assertThrows(RemoteReadException.class, () -> client.purgeUserChatActivity("u"));
            assertEquals(2, requests.size());
        }
    }

    private RemoteChatQueries<String, String, String> queries(ObjectMapper json, ActorDelegation.Signer signer) {
        var type = new TypeReference<Result<String>>() {};
        return new RemoteChatQueries<>(ORIGIN, TOKEN, false, TIMEOUT, TIMEOUT, json, metrics, signer, type, type, type);
    }

    private static String page(ChatQueries<String, String, String> client) {
        return client.queryChatPage("u", "all", "recent", "desc", "active", "cursor", 10, "from", "to", true, "open");
    }

    @Test
    @SuppressWarnings("unchecked")
    void everyQueryDelegatesItsOwnOperationAndRestoresContext() throws Exception {
        ChatQueries<String, String, String> owner = mock(ChatQueries.class);
        var verifier = mock(ActorDelegation.Verifier.class);
        var principal = mock(ActorDelegation.VerifiedPrincipal.class);
        when(principal.getProfileIdentity()).thenReturn(
                new com.raxim.myscoutee.domain.accounts.dto.ProfileIdentityDto("u", "account", "g"));
        var endpoint = new ChatQueriesEndpoint(owner, mapper, verifier);
        var signed = new LinkedHashMap<String, byte[]>();
        var context = SecurityContextHolder.getContext();
        when(owner.queryChatById("c", "u")).thenAnswer(call -> {
            assertSame(principal, SecurityContextHolder.getContext().getAuthentication().getPrincipal());
            assertEquals("g", JobGroupContext.groupId());
            return "detail";
        }).thenThrow(new ResponseStatusException(HttpStatus.NOT_FOUND)).thenThrow(IllegalStateException.class);
        when(page(owner)).thenReturn("page");
        when(owner.queryMessagesPage("c", "u", 2, null)).thenReturn("messages");
        when(owner.queryMessagesPage("c", "u", 2, "p", "m")).thenReturn("target");
        when(owner.queryMessagesPage("c", "u", 2, "p", "m", false)).thenReturn("preview");

        var values = List.of("detail", "page", "messages", "target", "preview");
        var signer = mock(ActorDelegation.Signer.class);
        when(signer.issueForCurrent(eq(AUDIENCE), eq("POST"), anyString(), any())).thenAnswer(call -> {
            signed.put(call.getArgument(2), call.getArgument(3));
            return "proof";
        });
        try (var client = queries(mapper, signer)) {
            for (var value : values) reply(200, new Result<>(true, value));
            assertEquals("detail", JobGroupContext.call("g", () -> client.queryChatById("c", "u")));
            assertEquals("page", page(client));
            assertEquals("messages", client.queryMessagesPage("c", "u", 2, null));
            assertEquals("target", client.queryMessagesPage("c", "u", 2, "p", "m"));
            assertEquals("preview", client.queryMessagesPage("c", "u", 2, "p", "m", false));
        }
        assertArrayEquals(paths(), signed.keySet().toArray());
        var bodies = new ArrayList<MockHttpServletRequest>();
        for (var sent : requests) {
            var path = sent.uri().getPath();
            assertTrue(delegated(path));
            var body = signed.get(path);
            var request = new MockHttpServletRequest("POST", "/context" + path);
            request.setContentType("application/json");
            request.setContent(body);
            request.addHeader(ActorDelegation.HEADER, sent.headers().firstValue(ActorDelegation.HEADER).orElseThrow());
            when(verifier.verifyPrincipal("proof", AUDIENCE, "POST", path, body)).thenReturn(principal);
            bodies.add(request);
        }
        var results = List.of(endpoint.querychatbyid_1(bodies.get(0)), endpoint.querychatpage_1(bodies.get(1)),
                endpoint.querymessagespage_1(bodies.get(2)), endpoint.querymessagespage_2(bodies.get(3)),
                endpoint.querymessagespage_3(bodies.get(4)));
        assertEquals(values.stream().map(v -> new Result<>(true, v)).toList(),
                results.stream().map(ResponseEntity::getBody).toList());
        assertSame(context, SecurityContextHolder.getContext());
        assertFalse(JobGroupContext.isActive());
        var detail = bodies.getFirst();
        detail.setContent(signed.get(QUERYCHATBYID_1));
        error(endpoint.querychatbyid_1(detail), 404, new ChatQueriesProtocol.Error("OWNER_REJECTED"));
        detail.setContent(signed.get(QUERYCHATBYID_1));
        error(endpoint.querychatbyid_1(detail), 503, new ChatQueriesProtocol.Error("CHAT_QUERIES_UNAVAILABLE"));
        assertSame(context, SecurityContextHolder.getContext());
        assertFalse(JobGroupContext.isActive());
    }

    @Test
    void invalidDelegationScopeOrBodyCannotReachOwner() throws Exception {
        var owner = mock(ChatQueries.class);
        var verifier = mock(ActorDelegation.Verifier.class);
        var endpoint = new ChatQueriesEndpoint(owner, mapper, verifier);
        var request = request("/context" + QUERYCHATBYID_1, new QueryChatById1(Scope.current(), "c", "u"));
        error(endpoint.querychatbyid_1(request), 403, new ChatQueriesProtocol.Error("INVALID_DELEGATION"));
        verifyNoInteractions(verifier);
        var principal = mock(ActorDelegation.VerifiedPrincipal.class);
        when(principal.getProfileIdentity()).thenReturn(
                new com.raxim.myscoutee.domain.accounts.dto.ProfileIdentityDto("u", null, null));
        when(verifier.verifyPrincipal(eq("proof"), eq(AUDIENCE), eq("POST"), anyString(), any())).thenReturn(principal);
        for (var scope : Arrays.asList(null, new Scope(null, null), new Scope(false, "g"), new Scope(true, "x".repeat(513)))) {
            var bad = request(QUERYCHATBYID_1, new QueryChatById1(scope, "c", "u"));
            bad.addHeader(ActorDelegation.HEADER, "proof");
            error(endpoint.querychatbyid_1(bad), 400, new ChatQueriesProtocol.Error("INVALID_REQUEST"));
        }
        var missingFlag = request(QUERYMESSAGESPAGE_3, new QueryMessagesPage2(Scope.current(), "c", "u", 2, "p", "m"));
        missingFlag.addHeader(ActorDelegation.HEADER, "proof");
        error(endpoint.querymessagespage_3(missingFlag), 400, new ChatQueriesProtocol.Error("INVALID_REQUEST"));
        verifyNoInteractions(owner);
        assertFalse(valid((QueryChatById1) null));
        assertFalse(valid((QueryChatPage1) null));
        assertFalse(valid((QueryMessagesPage1) null));
        assertFalse(valid((QueryMessagesPage2) null));
        assertFalse(valid((QueryMessagesPage3) null));
        assertTrue(valid(new QueryMessagesPage1(new Scope(true, null), "c", null, 2, "x".repeat(8192))));
        assertFalse(delegated("/other"));
        String longValue = "x".repeat(8193);
        assertFalse(valid(new QueryMessagesPage1(Scope.current(), "c", null, 2, longValue)));
        assertFalse(valid(new QueryMessagesPage2(Scope.current(), "c", null, 2, null, longValue)));
        assertFalse(valid(new QueryChatPage1(Scope.current(), "u", null, null, null, null, null,
                2, null, null, false, longValue)));
        assertEquals(mapper.valueToTree(Map.of("completed", true)), mapper.valueToTree(new Receipt(true)));
    }

    @Test
    void oversizedQueriesAreRejectedBeforeSigningOrPosting() {
        var signer = mock(ActorDelegation.Signer.class);
        var oversized = mock(ObjectMapper.class);
        when(oversized.writeValueAsBytes(any())).thenReturn(new byte[MAX_REQUEST_BYTES + 1]);
        try (var client = queries(oversized, signer);
             var privacy = new RemoteChatPrivacy(ORIGIN, TOKEN, false, TIMEOUT, TIMEOUT, oversized, metrics)) {
            assertThrows(IllegalArgumentException.class, () -> client.queryChatById("c", "u"));
            assertThrows(IllegalArgumentException.class, () -> privacy.purgeUserChatActivity("u"));
        }
        try (var client = queries(mapper, signer)) {
            assertThrows(IllegalArgumentException.class,
                    () -> client.queryMessagesPage("c", "u", 1, null, "x".repeat(8193), false));
        }
        verifyNoInteractions(signer);
        assertTrue(requests.isEmpty());
    }

    @Test
    void onlyExplicitOwnerRejectionsPropagateAsClientErrors() {
        var signer = mock(ActorDelegation.Signer.class);
        when(signer.issueForCurrent(eq(AUDIENCE), eq("POST"), anyString(), any())).thenReturn("proof");
        try (var client = queries(mapper, signer)) {
            reply(200, new Result<>(false, "stale"));
            assertThrows(RemoteReadException.class, () -> client.queryChatById("c", "u"));
            reply(200, new Result<>(true, null));
            assertNull(client.queryChatById("c", "u"));
            for (int status : List.of(302, 503)) {
                reply(status, Map.of("code", "OWNER_REJECTED"));
                assertThrows(RemoteReadException.class, () -> client.queryChatById("c", "u"));
            }
            reply(403, Map.of("code", "INVALID_DELEGATION"));
            assertThrows(RemoteReadException.class, () -> client.queryChatById("c", "u"));
            reply(403, Map.of("code", "OWNER_REJECTED"));
            assertEquals(HttpStatus.FORBIDDEN,
                    assertThrows(ResponseStatusException.class, () -> client.queryChatById("c", "u")).getStatusCode());
        }
    }
}
