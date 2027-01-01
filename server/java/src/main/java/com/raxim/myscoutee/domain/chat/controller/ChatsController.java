package com.raxim.myscoutee.domain.chat.controller;

import java.util.List;
import java.util.Map;
import tools.jackson.databind.JsonNode;
import org.springframework.dao.DataAccessException;
import org.springframework.http.HttpStatus;
import org.springframework.web.server.ResponseStatusException;

import org.springframework.web.bind.annotation.DeleteMapping;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.ExceptionHandler;
import org.springframework.web.bind.annotation.ResponseStatus;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RequestBody;
import org.springframework.web.bind.annotation.RequestMapping;
import org.springframework.web.bind.annotation.RequestParam;
import org.springframework.web.bind.annotation.RestController;

import com.raxim.myscoutee.domain.chat.dto.ConversationDtos.ChatDeviceDeleteRequestDto;
import com.raxim.myscoutee.domain.chat.dto.ConversationDtos.ChatDeviceUpsertRequestDto;
import com.raxim.myscoutee.domain.chat.dto.ChatMessageDtos.ChatMessageDto;
import com.raxim.myscoutee.domain.chat.dto.ConversationDtos.ChatHeaderSyncResponseDto;
import com.raxim.myscoutee.domain.accounts.dto.AuthDtos.UserChatCountersDto;
import com.raxim.myscoutee.domain.chat.dto.ConversationDtos.ChatMessageMutationRequestDto;
import com.raxim.myscoutee.domain.chat.dto.ConversationDtos.ChatMessagesPageResponseDto;
import com.raxim.myscoutee.domain.chat.dto.ConversationDtos.ChatMembersPageResponseDto;
import com.raxim.myscoutee.domain.chat.dto.ChatDtos.ChatPageResponseDto;
import com.raxim.myscoutee.domain.chat.dto.ConversationDtos.ChatPostMessageRequestDto;
import com.raxim.myscoutee.domain.chat.dto.ChatDtos.ChatDto;
import com.raxim.myscoutee.domain.access.api.AccessPolicyKeys;
import com.raxim.myscoutee.domain.access.api.RequiresPolicy;
import com.raxim.myscoutee.domain.chat.service.ChatService;

@RestController
@RequestMapping("/activities/chats")
public class ChatsController {
    private final ChatService chatService;

    public ChatsController(ChatService chatService) {
        this.chatService = chatService;
    }

    @ExceptionHandler(DataAccessException.class)
    @ResponseStatus(HttpStatus.SERVICE_UNAVAILABLE)
    public void unavailable() {}

    @GetMapping
    public List<ChatDto> queryChats(@RequestParam("userId") String userId) {
        return chatService.queryChats(userId);
    }

    @GetMapping("/{chatId}/header-sync")
    public ChatHeaderSyncResponseDto<UserChatCountersDto> syncChatHeader(
            @PathVariable("chatId") String chatId,
            @RequestParam("userId") String userId,
            @RequestParam(value = "knownRevision", required = false) Long knownRevision) {
        return chatService.syncChatHeader(chatId, userId, knownRevision);
    }

    record PageFlags(Boolean admin, Boolean pending) {
        static PageFlags from(Map<String, String> params) {
            return new PageFlags(flag(params.get("adminServiceOnly")), flag(params.get("pendingOnly")));
        }

        private static Boolean flag(String raw) {
            if (raw == null || raw.isEmpty()) return null;
            if (List.of("1", "t", "T", "true", "True", "TRUE").contains(raw)) return true;
            if (List.of("0", "f", "F", "false", "False", "FALSE").contains(raw)) return false;
            throw new ResponseStatusException(HttpStatus.BAD_REQUEST);
        }
    }

    @GetMapping("/page")
    public ChatPageResponseDto chatPage(
            @RequestParam("userId") String userId,
            @RequestParam(value = "contextFilter", required = false) String contextFilter,
            @RequestParam(value = "sort", required = false) String sort,
            @RequestParam(value = "sortDirection", required = false) String sortDirection,
            @RequestParam(value = "secondaryFilter", required = false) String secondaryFilter,
            @RequestParam(value = "cursor", required = false) String cursor,
            @RequestParam(value = "limit", required = false) Integer limit,
            @RequestParam(value = "rangeStartIso", required = false) String rangeStartIso,
            @RequestParam(value = "rangeEndIso", required = false) String rangeEndIso,
            @RequestParam Map<String, String> params,
            @RequestParam(value = "supportCaseFilter", required = false) String supportCaseFilter) {
        return queryChatPage(userId, contextFilter, sort, sortDirection, secondaryFilter, cursor, limit,
                rangeStartIso, rangeEndIso, PageFlags.from(params).admin(), supportCaseFilter);
    }

    public ChatPageResponseDto queryChatPage(String userId, String contextFilter, String sort,
            String sortDirection, String secondaryFilter, String cursor, Integer limit,
            String rangeStartIso, String rangeEndIso, Boolean adminServiceOnly, String supportCaseFilter) {
        return chatService.queryChatPage(
                userId,
                contextFilter,
                sort,
                sortDirection,
                secondaryFilter,
                cursor,
                limit,
                rangeStartIso,
                rangeEndIso,
                adminServiceOnly,
                supportCaseFilter);
    }

    @GetMapping("/by-id/{chatId}")
    public ChatDto queryChatById(
            @PathVariable("chatId") String chatId,
            @RequestParam("userId") String userId) {
        return chatService.queryChatById(chatId, userId);
    }

    public record ContactChatRequest(String targetUserId) {}

    @PostMapping("/contact")
    public ChatDto ensureContactChat(@RequestBody ContactChatRequest request,
            @RequestParam(value = "userId", required = false) String userId) {
        try {
            return chatService.ensureContactChat(userId, request == null ? null : request.targetUserId());
        } catch (DataAccessException failure) {
            throw new ResponseStatusException(HttpStatus.SERVICE_UNAVAILABLE, null, failure);
        }
    }

    @GetMapping("/{chatId}/messages")
    public ChatMessagesPageResponseDto queryMessagesPage(
            @PathVariable("chatId") String chatId,
            @RequestParam("userId") String userId,
            @RequestParam(value = "cursor", required = false) String cursor,
            @RequestParam(value = "limit", required = false) Integer limit,
            @RequestParam(value = "targetMessageId", required = false) String targetMessageId) {
        return chatService.queryMessagesPage(chatId, userId, limit, cursor, targetMessageId);
    }

    @GetMapping("/{chatId}/members/page")
    public ChatMembersPageResponseDto membersPage(
            @PathVariable("chatId") String chatId,
            @RequestParam("userId") String userId,
            @RequestParam(value = "cursor", required = false) String cursor,
            @RequestParam(value = "limit", required = false) Integer limit,
            @RequestParam Map<String, String> params) {
        return queryMembersPage(chatId, userId, cursor, limit, PageFlags.from(params).pending());
    }

    public ChatMembersPageResponseDto queryMembersPage(String chatId, String userId, String cursor,
            Integer limit, Boolean pendingOnly) {
        return chatService.queryMembersPage(chatId, userId, limit, cursor, pendingOnly);
    }

    @PostMapping("/{chatId}/messages")
    @RequiresPolicy(
            key = AccessPolicyKeys.CHAT_MESSAGE_CREATE,
            subject = "#userId ?: #actorUserId",
            resourceId = "#chatId",
            skipWhenAuthenticationOptional = true)
    public ChatMessageDto sendMessage(
            @PathVariable("chatId") String chatId,
            @RequestBody ChatPostMessageRequestDto request,
            @RequestParam(value = "userId", required = false) String userId) {
        if (request == null) {
            return null;
        }
        return chatService.sendMessage(chatId, userId, request.text(), null, request.replyTo(), request.attachments());
    }

    @PostMapping("/{chatId}/messages/{messageId}/edit")
    @RequiresPolicy(
            key = AccessPolicyKeys.CHAT_MESSAGE_EDIT,
            subject = "#userId ?: #actorUserId",
            resourceId = "#chatId",
            skipWhenAuthenticationOptional = true)
    public ChatMessageDto editMessage(
            @PathVariable("chatId") String chatId,
            @PathVariable("messageId") String messageId,
            @RequestBody ChatMessageMutationRequestDto request,
            @RequestParam(value = "userId", required = false) String userId) {
        return chatService.editMessage(chatId, userId, messageId, request == null ? "" : request.text());
    }

    @PostMapping("/{chatId}/messages/{messageId}/delete")
    @RequiresPolicy(
            key = AccessPolicyKeys.CHAT_MESSAGE_DELETE,
            subject = "#userId ?: #actorUserId",
            resourceId = "#chatId",
            skipWhenAuthenticationOptional = true)
    public ChatMessageDto deleteMessage(
            @PathVariable("chatId") String chatId,
            @PathVariable("messageId") String messageId,
            @RequestParam(value = "userId", required = false) String userId) {
        return chatService.deleteMessage(chatId, userId, messageId);
    }

    @PostMapping("/{chatId}/messages/{messageId}/pin")
    @RequiresPolicy(
            key = AccessPolicyKeys.CHAT_MESSAGE_PIN,
            subject = "#userId ?: #actorUserId",
            resourceId = "#chatId",
            skipWhenAuthenticationOptional = true)
    public ChatMessageDto pinMessage(
            @PathVariable("chatId") String chatId,
            @PathVariable("messageId") String messageId,
            @RequestBody ChatMessageMutationRequestDto request,
            @RequestParam(value = "userId", required = false) String userId) {
        return chatService.pinMessage(chatId, userId, messageId, request != null && Boolean.TRUE.equals(request.pinned()));
    }

    @PostMapping("/{chatId}/messages/{messageId}/reaction")
    @RequiresPolicy(
            key = AccessPolicyKeys.CHAT_REACTION_MANAGE,
            subject = "#userId ?: #actorUserId",
            resourceId = "#chatId",
            skipWhenAuthenticationOptional = true)
    public ChatMessageDto reactToMessage(
            @PathVariable("chatId") String chatId,
            @PathVariable("messageId") String messageId,
            @RequestBody ChatMessageMutationRequestDto request,
            @RequestParam(value = "userId", required = false) String userId) {
        return chatService.reactToMessage(chatId, userId, messageId, request == null ? "" : request.emoji());
    }

    @PostMapping("/{chatId}/messages/{messageId}/attachments")
    @RequiresPolicy(
            key = AccessPolicyKeys.CHAT_ATTACHMENT_ADD,
            subject = "#userId ?: #actorUserId",
            resourceId = "#chatId",
            skipWhenAuthenticationOptional = true)
    public ChatMessageDto updateMessageAttachments(
            @PathVariable("chatId") String chatId,
            @PathVariable("messageId") String messageId,
            @RequestBody ChatMessageMutationRequestDto request,
            @RequestParam(value = "userId", required = false) String userId) {
        return chatService.updateMessageAttachments(chatId, userId, messageId, request == null ? null : request.attachments());
    }

    private static String deviceField(JsonNode body, String key) {
        var value = body.get(key);
        if (value == null || value.isNull()) return null;
        if (!value.isString()) throw new ResponseStatusException(HttpStatus.BAD_REQUEST);
        return value.asString();
    }

    private static ChatDeviceUpsertRequestDto deviceRequest(JsonNode body) {
        if (body.isNull()) return null;
        var enabled = body.get("notificationsEnabled");
        if (!body.isObject() || (enabled != null && !enabled.isNull() && !enabled.isBoolean()))
            throw new ResponseStatusException(HttpStatus.BAD_REQUEST);
        return new ChatDeviceUpsertRequestDto(null, deviceField(body, "deviceId"), deviceField(body, "platform"),
                deviceField(body, "firebaseToken"), deviceField(body, "huaweiToken"),
                enabled == null || enabled.isNull() ? null : enabled.booleanValue());
    }

    @PostMapping("/devices")
    public void registerDevice(@RequestBody JsonNode body) {
        upsertDevice(deviceRequest(body), null);
    }

    public void upsertDevice(
            @RequestBody ChatDeviceUpsertRequestDto request,
            @RequestParam(value = "userId", required = false) String userId) {
        chatService.upsertDevice(request == null
                ? null
                : new ChatDeviceUpsertRequestDto(
                        request.userId() == null ? userId : request.userId(),
                        request.deviceId(),
                        request.platform(),
                        request.firebaseToken(),
                        request.huaweiToken(),
                        request.notificationsEnabled()));
    }

    @DeleteMapping("/devices")
    public void removeDevice(@RequestBody(required = false) JsonNode body, @RequestParam Map<String, String> query) {
        if (body == null) {
            deleteDevice(null, null, query.get("deviceId"), query.get("firebaseToken"));
            return;
        }
        var input = deviceRequest(body);
        if (input != null) deleteDevice(new ChatDeviceDeleteRequestDto(null, input.deviceId(),
                input.firebaseToken(), input.huaweiToken()), null, null, null);
    }

    public void deleteDevice(
            @RequestBody(required = false) ChatDeviceDeleteRequestDto request,
            @RequestParam(value = "userId", required = false) String userId,
            @RequestParam(value = "deviceId", required = false) String deviceId,
            @RequestParam(value = "firebaseToken", required = false) String firebaseToken) {
        ChatDeviceDeleteRequestDto resolvedRequest = request != null
                ? new ChatDeviceDeleteRequestDto(
                        request.userId() == null ? userId : request.userId(),
                        request.deviceId(),
                        request.firebaseToken(), request.huaweiToken())
                : new ChatDeviceDeleteRequestDto(userId, deviceId, firebaseToken, null);
        chatService.deleteDevice(resolvedRequest);
    }


}
