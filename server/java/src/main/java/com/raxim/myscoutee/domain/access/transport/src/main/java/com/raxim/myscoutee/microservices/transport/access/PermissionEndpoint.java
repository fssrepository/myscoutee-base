package com.raxim.myscoutee.microservices.transport.access;

import java.util.Collections;
import java.util.function.Function;
import java.util.function.Predicate;
import com.raxim.myscoutee.domain.access.api.AccessPermissions;
import com.raxim.myscoutee.microservices.transport.common.ReadQueryBodies;
import com.raxim.myscoutee.microservices.transport.security.ActorDelegation;
import com.raxim.myscoutee.microservices.transport.security.DelegatedActorContext;
import jakarta.servlet.http.HttpServletRequest;
import org.springframework.http.CacheControl;
import org.springframework.http.ResponseEntity;
import org.springframework.security.access.AccessDeniedException;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.server.ResponseStatusException;
import tools.jackson.databind.ObjectMapper;

public abstract class PermissionEndpoint<P extends AccessPermissions> {
    final P owner;
    private final ObjectMapper mapper;
    private final ActorDelegation.Verifier verifier;
    PermissionEndpoint(P owner, ObjectMapper mapper, ActorDelegation.Verifier verifier) {
        this.owner = owner; this.mapper = mapper; this.verifier = verifier;
    }
    @PostMapping(value = PermissionQueries.CAN, produces = "application/json")
    public ResponseEntity<?> can(HttpServletRequest request) throws java.io.IOException {
        return read(request, PermissionQueries.CAN, PermissionQueries.CanQuery.class,
                PermissionQueries::valid, query -> new PermissionQueries.Decision(owner.can(query.policyKey(), query.actorUserId(), query.subjectUserId(), query.resourceId())));
    }
    @PostMapping(value = PermissionQueries.RESOLVE_CHAT_ACTOR_USER_ID, produces = "application/json")
    public ResponseEntity<?> resolveChatActorUserId(HttpServletRequest request) throws java.io.IOException {
        return read(request, PermissionQueries.RESOLVE_CHAT_ACTOR_USER_ID, PermissionQueries.ResolveChatActorUserIdQuery.class,
                PermissionQueries::valid, query -> new PermissionQueries.ActorResult(true, owner.resolveChatActorUserId(query.chatId(), query.profileId())));
    }
    @PostMapping(value = PermissionQueries.CAN_CURRENT_ACTOR_CREATE_CHAT_MESSAGE, produces = "application/json")
    public ResponseEntity<?> canCurrentActorCreateChatMessage(HttpServletRequest request) throws java.io.IOException {
        return read(request, PermissionQueries.CAN_CURRENT_ACTOR_CREATE_CHAT_MESSAGE, PermissionQueries.CanCurrentActorCreateChatMessageQuery.class,
                PermissionQueries::valid, query -> new PermissionQueries.Decision(owner.canCurrentActorCreateChatMessage(query.userId(), query.chatId())));
    }
    @PostMapping(value = PermissionQueries.CAN_CURRENT_ACTOR_EDIT_CHAT_MESSAGE, produces = "application/json")
    public ResponseEntity<?> canCurrentActorEditChatMessage(HttpServletRequest request) throws java.io.IOException {
        return read(request, PermissionQueries.CAN_CURRENT_ACTOR_EDIT_CHAT_MESSAGE, PermissionQueries.CanCurrentActorEditChatMessageQuery.class,
                PermissionQueries::valid, query -> new PermissionQueries.Decision(owner.canCurrentActorEditChatMessage(query.userId(), query.chatId())));
    }
    @PostMapping(value = PermissionQueries.CAN_CURRENT_ACTOR_DELETE_CHAT_MESSAGE, produces = "application/json")
    public ResponseEntity<?> canCurrentActorDeleteChatMessage(HttpServletRequest request) throws java.io.IOException {
        return read(request, PermissionQueries.CAN_CURRENT_ACTOR_DELETE_CHAT_MESSAGE, PermissionQueries.CanCurrentActorDeleteChatMessageQuery.class,
                PermissionQueries::valid, query -> new PermissionQueries.Decision(owner.canCurrentActorDeleteChatMessage(query.userId(), query.chatId())));
    }
    @PostMapping(value = PermissionQueries.CAN_CURRENT_ACTOR_PIN_CHAT_MESSAGE, produces = "application/json")
    public ResponseEntity<?> canCurrentActorPinChatMessage(HttpServletRequest request) throws java.io.IOException {
        return read(request, PermissionQueries.CAN_CURRENT_ACTOR_PIN_CHAT_MESSAGE, PermissionQueries.CanCurrentActorPinChatMessageQuery.class,
                PermissionQueries::valid, query -> new PermissionQueries.Decision(owner.canCurrentActorPinChatMessage(query.userId(), query.chatId())));
    }
    @PostMapping(value = PermissionQueries.CAN_CURRENT_ACTOR_MANAGE_CHAT_REACTION, produces = "application/json")
    public ResponseEntity<?> canCurrentActorManageChatReaction(HttpServletRequest request) throws java.io.IOException {
        return read(request, PermissionQueries.CAN_CURRENT_ACTOR_MANAGE_CHAT_REACTION, PermissionQueries.CanCurrentActorManageChatReactionQuery.class,
                PermissionQueries::valid, query -> new PermissionQueries.Decision(owner.canCurrentActorManageChatReaction(query.userId(), query.chatId())));
    }
    @PostMapping(value = PermissionQueries.CAN_CURRENT_ACTOR_ADD_CHAT_ATTACHMENT, produces = "application/json")
    public ResponseEntity<?> canCurrentActorAddChatAttachment(HttpServletRequest request) throws java.io.IOException {
        return read(request, PermissionQueries.CAN_CURRENT_ACTOR_ADD_CHAT_ATTACHMENT, PermissionQueries.CanCurrentActorAddChatAttachmentQuery.class,
                PermissionQueries::valid, query -> new PermissionQueries.Decision(owner.canCurrentActorAddChatAttachment(query.userId(), query.chatId())));
    }
    @PostMapping(value = PermissionQueries.CAN_CURRENT_ACTOR_MANAGE_SUPPORT_CHAT, produces = "application/json")
    public ResponseEntity<?> canCurrentActorManageSupportChat(HttpServletRequest request) throws java.io.IOException {
        return read(request, PermissionQueries.CAN_CURRENT_ACTOR_MANAGE_SUPPORT_CHAT, PermissionQueries.CanCurrentActorManageSupportChatQuery.class,
                PermissionQueries::valid, query -> new PermissionQueries.Decision(owner.canCurrentActorManageSupportChat(query.userId(), query.chatId())));
    }
    @PostMapping(value = PermissionQueries.CAN_CURRENT_ACTOR_EDIT_PROFILE, produces = "application/json")
    public ResponseEntity<?> canCurrentActorEditProfile(HttpServletRequest request) throws java.io.IOException {
        return read(request, PermissionQueries.CAN_CURRENT_ACTOR_EDIT_PROFILE, PermissionQueries.CanCurrentActorEditProfileQuery.class,
                PermissionQueries::valid, query -> new PermissionQueries.Decision(owner.canCurrentActorEditProfile(query.userId())));
    }
    @PostMapping(value = PermissionQueries.CAN_CURRENT_ACTOR_DELETE_PROFILE, produces = "application/json")
    public ResponseEntity<?> canCurrentActorDeleteProfile(HttpServletRequest request) throws java.io.IOException {
        return read(request, PermissionQueries.CAN_CURRENT_ACTOR_DELETE_PROFILE, PermissionQueries.CanCurrentActorDeleteProfileQuery.class,
                PermissionQueries::valid, query -> new PermissionQueries.Decision(owner.canCurrentActorDeleteProfile(query.userId())));
    }
    @PostMapping(value = PermissionQueries.CAN_CURRENT_ACTOR_UPLOAD_MEDIA, produces = "application/json")
    public ResponseEntity<?> canCurrentActorUploadMedia(HttpServletRequest request) throws java.io.IOException {
        return read(request, PermissionQueries.CAN_CURRENT_ACTOR_UPLOAD_MEDIA, PermissionQueries.CanCurrentActorUploadMediaQuery.class,
                PermissionQueries::valid, query -> new PermissionQueries.Decision(owner.canCurrentActorUploadMedia(query.ownerUserId())));
    }
    @PostMapping(value = PermissionQueries.CAN_CURRENT_ACTOR_IMPORT_MEDIA, produces = "application/json")
    public ResponseEntity<?> canCurrentActorImportMedia(HttpServletRequest request) throws java.io.IOException {
        return read(request, PermissionQueries.CAN_CURRENT_ACTOR_IMPORT_MEDIA, PermissionQueries.CanCurrentActorImportMediaQuery.class,
                PermissionQueries::valid, query -> new PermissionQueries.Decision(owner.canCurrentActorImportMedia(query.ownerUserId())));
    }
    @PostMapping(value = PermissionQueries.CAN_CURRENT_ACTOR_SUBMIT_PRIVACY_CONSENT, produces = "application/json")
    public ResponseEntity<?> canCurrentActorSubmitPrivacyConsent(HttpServletRequest request) throws java.io.IOException {
        return read(request, PermissionQueries.CAN_CURRENT_ACTOR_SUBMIT_PRIVACY_CONSENT, PermissionQueries.CanCurrentActorSubmitPrivacyConsentQuery.class,
                PermissionQueries::valid, query -> new PermissionQueries.Decision(owner.canCurrentActorSubmitPrivacyConsent(query.userId())));
    }
    @PostMapping(value = PermissionQueries.CAN_ACCESS_CHAT, produces = "application/json")
    public ResponseEntity<?> canAccessChat(HttpServletRequest request) throws java.io.IOException {
        return read(request, PermissionQueries.CAN_ACCESS_CHAT, PermissionQueries.CanAccessChatQuery.class,
                PermissionQueries::valid, query -> new PermissionQueries.Decision(owner.canAccessChat(query.chatId(), query.actorUserId())));
    }
    @PostMapping(value = PermissionQueries.CAN_MANAGE_SUPPORT_CHAT, produces = "application/json")
    public ResponseEntity<?> canManageSupportChat(HttpServletRequest request) throws java.io.IOException {
        return read(request, PermissionQueries.CAN_MANAGE_SUPPORT_CHAT, PermissionQueries.CanManageSupportChatQuery.class,
                PermissionQueries::valid, query -> new PermissionQueries.Decision(owner.canManageSupportChat(query.chatId(), query.actorUserId())));
    }
    @PostMapping(value = PermissionQueries.HAS_EXPLICIT_GRANT, produces = "application/json")
    public ResponseEntity<?> hasExplicitGrant(HttpServletRequest request) throws java.io.IOException {
        return read(request, PermissionQueries.HAS_EXPLICIT_GRANT, PermissionQueries.HasExplicitGrantQuery.class,
                PermissionQueries::valid, query -> new PermissionQueries.Decision(owner.hasExplicitGrant(query.subjectUserId(), query.permission(), query.resourceType(), query.resourceId(), query.expectedEffect())));
    }
    @PostMapping(value = PermissionQueries.REQUIRES_AUTHENTICATED_ACTOR, produces = "application/json")
    public ResponseEntity<?> requiresAuthenticatedActor(HttpServletRequest request) throws java.io.IOException {
        return read(request, PermissionQueries.REQUIRES_AUTHENTICATED_ACTOR, PermissionQueries.RequiresAuthenticatedActorQuery.class,
                PermissionQueries::valid, query -> new PermissionQueries.Decision(owner.requiresAuthenticatedActor()));
    }
    final <T> ResponseEntity<?> read(HttpServletRequest request, String path, Class<T> type,
            Predicate<T> valid, Function<T, Object> action) throws java.io.IOException {
        try {
            var proofs = Collections.list(request.getHeaders(ActorDelegation.HEADER));
            if (proofs.size() > 1) throw new AccessDeniedException("Ambiguous actor proof");
            byte[] bytes = ReadQueryBodies.readBytes(request, PermissionQueries.MAX_REQUEST_BYTES);
            var principal = proofs.isEmpty() ? null : verifier.verifyPrincipal(proofs.getFirst(),
                    PermissionQueries.AUDIENCE, "POST", path, bytes);
            T query = ReadQueryBodies.decode(bytes, mapper, type, valid, false);
            // A service capability is never the application's current actor.
            try (var ignored = principal == null ? DelegatedActorContext.withoutActor() : DelegatedActorContext.open(principal)) {
                return response(200, action.apply(query));
            }
        } catch (AccessDeniedException denied) { return response(403, new PermissionQueries.Error("INVALID_DELEGATION")); }
        catch (ReadQueryBodies.RejectedQuery invalid) { return response(invalid.status(), new PermissionQueries.Error(invalid.code())); }
        catch (ResponseStatusException rejected) {
            int status = rejected.getStatusCode().value();
            return response(status >= 400 && status < 500 ? status : 503, new PermissionQueries.Error("OWNER_REJECTED"));
        }
        catch (RuntimeException unavailable) { return response(503, new PermissionQueries.Error("ACCESS_PERMISSIONS_UNAVAILABLE")); }
    }
    final ResponseEntity<?> response(int status, Object body) {
        return ResponseEntity.status(status).cacheControl(CacheControl.noStore()).body(body);
    }
}
