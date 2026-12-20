package com.raxim.myscoutee.microservices.transport.access;

import java.net.URI;
import java.time.Duration;
import java.util.Map;
import com.raxim.myscoutee.domain.access.api.AccessPermissions;
import com.raxim.myscoutee.domain.access.api.AccessGrantEffect;
import com.raxim.myscoutee.microservices.transport.common.RemoteReadTransport;
import com.raxim.myscoutee.microservices.transport.security.ActorDelegation;
import io.micrometer.core.instrument.MeterRegistry;
import org.springframework.security.core.context.SecurityContextHolder;
import tools.jackson.core.type.TypeReference;
import tools.jackson.databind.ObjectMapper;

public abstract class PermissionClient extends RemoteReadTransport implements AccessPermissions {
    private final ObjectMapper mapper;
    private final ActorDelegation.Signer signer;
    PermissionClient(URI origin, String token, boolean allowHttp, Duration connectTimeout,
            Duration requestTimeout, ObjectMapper mapper, MeterRegistry metrics, ActorDelegation.Signer signer) {
        super(origin, token, allowHttp, connectTimeout, requestTimeout, mapper, metrics); this.mapper = mapper; this.signer = signer;
    }
    @Override public boolean can(String policyKey, String actorUserId, String subjectUserId, String resourceId) {
        var query = new PermissionQueries.CanQuery(policyKey, actorUserId, subjectUserId, resourceId);
        return read(PermissionQueries.CAN, query, PermissionQueries.valid(query),
                new TypeReference<PermissionQueries.Decision>() {}, value -> value.allowed() != null).allowed();
    }
    @Override public String resolveChatActorUserId(String chatId, String profileId) {
        var query = new PermissionQueries.ResolveChatActorUserIdQuery(chatId, profileId);
        return read(PermissionQueries.RESOLVE_CHAT_ACTOR_USER_ID, query, PermissionQueries.valid(query),
                new TypeReference<PermissionQueries.ActorResult>() {}, value -> Boolean.TRUE.equals(value.resolved()) && (value.userId() == null || value.userId().length() <= 512)).userId();
    }
    @Override public boolean canCurrentActorCreateChatMessage(String userId, String chatId) {
        var query = new PermissionQueries.CanCurrentActorCreateChatMessageQuery(userId, chatId);
        return read(PermissionQueries.CAN_CURRENT_ACTOR_CREATE_CHAT_MESSAGE, query, PermissionQueries.valid(query),
                new TypeReference<PermissionQueries.Decision>() {}, value -> value.allowed() != null).allowed();
    }
    @Override public boolean canCurrentActorEditChatMessage(String userId, String chatId) {
        var query = new PermissionQueries.CanCurrentActorEditChatMessageQuery(userId, chatId);
        return read(PermissionQueries.CAN_CURRENT_ACTOR_EDIT_CHAT_MESSAGE, query, PermissionQueries.valid(query),
                new TypeReference<PermissionQueries.Decision>() {}, value -> value.allowed() != null).allowed();
    }
    @Override public boolean canCurrentActorDeleteChatMessage(String userId, String chatId) {
        var query = new PermissionQueries.CanCurrentActorDeleteChatMessageQuery(userId, chatId);
        return read(PermissionQueries.CAN_CURRENT_ACTOR_DELETE_CHAT_MESSAGE, query, PermissionQueries.valid(query),
                new TypeReference<PermissionQueries.Decision>() {}, value -> value.allowed() != null).allowed();
    }
    @Override public boolean canCurrentActorPinChatMessage(String userId, String chatId) {
        var query = new PermissionQueries.CanCurrentActorPinChatMessageQuery(userId, chatId);
        return read(PermissionQueries.CAN_CURRENT_ACTOR_PIN_CHAT_MESSAGE, query, PermissionQueries.valid(query),
                new TypeReference<PermissionQueries.Decision>() {}, value -> value.allowed() != null).allowed();
    }
    @Override public boolean canCurrentActorManageChatReaction(String userId, String chatId) {
        var query = new PermissionQueries.CanCurrentActorManageChatReactionQuery(userId, chatId);
        return read(PermissionQueries.CAN_CURRENT_ACTOR_MANAGE_CHAT_REACTION, query, PermissionQueries.valid(query),
                new TypeReference<PermissionQueries.Decision>() {}, value -> value.allowed() != null).allowed();
    }
    @Override public boolean canCurrentActorAddChatAttachment(String userId, String chatId) {
        var query = new PermissionQueries.CanCurrentActorAddChatAttachmentQuery(userId, chatId);
        return read(PermissionQueries.CAN_CURRENT_ACTOR_ADD_CHAT_ATTACHMENT, query, PermissionQueries.valid(query),
                new TypeReference<PermissionQueries.Decision>() {}, value -> value.allowed() != null).allowed();
    }
    @Override public boolean canCurrentActorManageSupportChat(String userId, String chatId) {
        var query = new PermissionQueries.CanCurrentActorManageSupportChatQuery(userId, chatId);
        return read(PermissionQueries.CAN_CURRENT_ACTOR_MANAGE_SUPPORT_CHAT, query, PermissionQueries.valid(query),
                new TypeReference<PermissionQueries.Decision>() {}, value -> value.allowed() != null).allowed();
    }
    @Override public boolean canCurrentActorEditProfile(String userId) {
        var query = new PermissionQueries.CanCurrentActorEditProfileQuery(userId);
        return read(PermissionQueries.CAN_CURRENT_ACTOR_EDIT_PROFILE, query, PermissionQueries.valid(query),
                new TypeReference<PermissionQueries.Decision>() {}, value -> value.allowed() != null).allowed();
    }
    @Override public boolean canCurrentActorDeleteProfile(String userId) {
        var query = new PermissionQueries.CanCurrentActorDeleteProfileQuery(userId);
        return read(PermissionQueries.CAN_CURRENT_ACTOR_DELETE_PROFILE, query, PermissionQueries.valid(query),
                new TypeReference<PermissionQueries.Decision>() {}, value -> value.allowed() != null).allowed();
    }
    @Override public boolean canCurrentActorUploadMedia(String ownerUserId) {
        var query = new PermissionQueries.CanCurrentActorUploadMediaQuery(ownerUserId);
        return read(PermissionQueries.CAN_CURRENT_ACTOR_UPLOAD_MEDIA, query, PermissionQueries.valid(query),
                new TypeReference<PermissionQueries.Decision>() {}, value -> value.allowed() != null).allowed();
    }
    @Override public boolean canCurrentActorImportMedia(String ownerUserId) {
        var query = new PermissionQueries.CanCurrentActorImportMediaQuery(ownerUserId);
        return read(PermissionQueries.CAN_CURRENT_ACTOR_IMPORT_MEDIA, query, PermissionQueries.valid(query),
                new TypeReference<PermissionQueries.Decision>() {}, value -> value.allowed() != null).allowed();
    }
    @Override public boolean canCurrentActorSubmitPrivacyConsent(String userId) {
        var query = new PermissionQueries.CanCurrentActorSubmitPrivacyConsentQuery(userId);
        return read(PermissionQueries.CAN_CURRENT_ACTOR_SUBMIT_PRIVACY_CONSENT, query, PermissionQueries.valid(query),
                new TypeReference<PermissionQueries.Decision>() {}, value -> value.allowed() != null).allowed();
    }
    @Override public boolean canAccessChat(String chatId, String actorUserId) {
        var query = new PermissionQueries.CanAccessChatQuery(chatId, actorUserId);
        return read(PermissionQueries.CAN_ACCESS_CHAT, query, PermissionQueries.valid(query),
                new TypeReference<PermissionQueries.Decision>() {}, value -> value.allowed() != null).allowed();
    }
    @Override public boolean canManageSupportChat(String chatId, String actorUserId) {
        var query = new PermissionQueries.CanManageSupportChatQuery(chatId, actorUserId);
        return read(PermissionQueries.CAN_MANAGE_SUPPORT_CHAT, query, PermissionQueries.valid(query),
                new TypeReference<PermissionQueries.Decision>() {}, value -> value.allowed() != null).allowed();
    }
    @Override public boolean hasExplicitGrant(String subjectUserId, String permission, String resourceType, String resourceId, AccessGrantEffect expectedEffect) {
        var query = new PermissionQueries.HasExplicitGrantQuery(subjectUserId, permission, resourceType, resourceId, expectedEffect);
        return read(PermissionQueries.HAS_EXPLICIT_GRANT, query, PermissionQueries.valid(query),
                new TypeReference<PermissionQueries.Decision>() {}, value -> value.allowed() != null).allowed();
    }
    @Override public boolean requiresAuthenticatedActor() {
        var query = new PermissionQueries.RequiresAuthenticatedActorQuery();
        return read(PermissionQueries.REQUIRES_AUTHENTICATED_ACTOR, query, PermissionQueries.valid(query),
                new TypeReference<PermissionQueries.Decision>() {}, value -> value.allowed() != null).allowed();
    }
    final <T> T read(String path, Object query, boolean valid, TypeReference<T> type, java.util.function.Predicate<T> resultValid) {
        if (!valid) throw new IllegalArgumentException("Invalid access-permission query");
        byte[] bytes = mapper.writeValueAsBytes(query);
        if (bytes.length > PermissionQueries.MAX_REQUEST_BYTES) throw new IllegalArgumentException("Request exceeds limit");
        var authentication = SecurityContextHolder.getContext().getAuthentication();
        Map<String, String> headers = Map.of();
        // Media cookies are validated by the public authorization owner, but confer
        // no account authority. Query the existing explicit-identity read policy;
        // do not promote this credential into an account delegation.
        boolean mediaRead = PermissionQueries.CAN.equals(path)
                && query instanceof PermissionQueries.CanQuery decision
                && "media.read".equals(decision.policyKey())
                && authentication != null && authentication.isAuthenticated()
                && authentication.getPrincipal() instanceof String mediaUser
                && mediaUser.equals(decision.actorUserId()) && mediaUser.equals(decision.subjectUserId())
                && authentication.getAuthorities().size() == 1
                && "MEDIA".equals(authentication.getAuthorities().iterator().next().getAuthority());
        if (!mediaRead && authentication != null && authentication.isAuthenticated()
                && !(authentication instanceof org.springframework.security.authentication.AnonymousAuthenticationToken)
                && !(authentication instanceof com.raxim.myscoutee.microservices.transport.common.InternalReadCredentialFilter.ServiceAuthentication)) {
            headers = Map.of(ActorDelegation.HEADER, signer.issueForCurrent(PermissionQueries.AUDIENCE, "POST", path, bytes));
        }
        try {
            return exchangeAuthorized(path, bytes, type, "access-permissions." + path.substring(path.lastIndexOf('/') + 1),
                    PermissionQueries.MAX_RESPONSE_BYTES, resultValid, headers);
        } catch (RemoteReadException rejected) {
            if (rejected.status() == 403 && "INVALID_DELEGATION".equals(rejected.remoteCode()))
                throw new org.springframework.security.access.AccessDeniedException("Invalid actor delegation");
            if (rejected.status() >= 400 && rejected.status() < 500 && "OWNER_REJECTED".equals(rejected.remoteCode()))
                throw new org.springframework.web.server.ResponseStatusException(org.springframework.http.HttpStatusCode.valueOf(rejected.status()));
            throw rejected;
        }
    }
}
