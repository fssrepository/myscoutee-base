package com.raxim.myscoutee.domain.chat.mapper;

import java.time.Instant;
import java.util.Collection;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Set;
import java.util.Objects;
import java.util.Optional;

import org.bson.Document;
import org.springframework.stereotype.Component;
import org.springframework.util.StringUtils;

import com.raxim.myscoutee.domain.chat.document.Chat;
import com.raxim.myscoutee.domain.chat.document.ChatMessage;
import com.raxim.myscoutee.domain.chat.document.ChatMessage.ChatAvatarRecord;
import com.raxim.myscoutee.domain.chat.document.ChatMessage.ChatMessageAttachmentRecord;
import com.raxim.myscoutee.domain.chat.document.ChatMessage.ChatMessageReactionRecord;
import com.raxim.myscoutee.domain.chat.document.ChatMessage.ChatMessageReplyRecord;
import com.raxim.myscoutee.domain.chat.document.ChatMessage.ChatReadAvatarRecord;
import com.raxim.myscoutee.domain.accounts.api.ProfileSummary;
import com.raxim.myscoutee.domain.chat.dto.ChatMessageDtos.ChatMessageAttachmentDto;
import com.raxim.myscoutee.domain.chat.dto.ChatMessageDtos.ChatMessageDto;
import com.raxim.myscoutee.domain.chat.dto.ChatMessageDtos.ChatMessageReactionDto;
import com.raxim.myscoutee.domain.chat.dto.ChatMessageDtos.ChatMessageReplyDto;
import com.raxim.myscoutee.domain.chat.dto.ChatMessageDtos.ChatReadAvatarDto;
import com.raxim.myscoutee.domain.chat.service.ChatStreamEvent;

@Component
public class ChatMessageMapper {
    public interface SystemText {
        String forMessage(String messageId);
    }

    private final SystemText systemText;
    private final ProfileSummary.Lookup usersRepository;

    public ChatMessageMapper(ProfileSummary.Lookup usersRepository, Optional<SystemText> systemText) {
        this.systemText = systemText.orElse(null);
        this.usersRepository = usersRepository;
    }

    /** Fill the existing per-page cache in batches before mapping; missing profiles are cached as absent. */
    public List<ChatMessageDto> toDtos(List<ChatMessage> messages, String viewerUserId) {
        return toDtos(messages, viewerUserId, List.of(), Set.of());
    }

    public List<ChatMessageDto> toDtos(List<ChatMessage> messages, String viewerUserId,
            Collection<String> members, Set<String> hidden) {
        var userCache = messageProfiles(messages);
        return messages.stream().map(message -> toDto(message, viewerUserId, userCache, members, hidden)).toList();
    }

    private Map<String, ProfileSummary> messageProfiles(List<ChatMessage> messages) {
        Map<String, ProfileSummary> userCache = new java.util.LinkedHashMap<>();
        for (ChatMessage message : messages) {
            if (message == null) continue;
            addProfileId(userCache, message.getSenderAvatar() == null ? null : message.getSenderAvatar().getId());
            if (StringUtils.hasText(message.getDeletedAtIso())) continue;
            addProfileId(userCache, message.getSubjectUserId());
            for (var attachment : safeAttachments(message.getAttachments())) {
                if (attachment == null || !"poll".equalsIgnoreCase(safeText(attachment.getType()))) continue;
                var voters = new java.util.LinkedHashSet<String>();
                ChatMessage.collectPollVoterUserIds(attachment.getDescription(), voters);
                voters.forEach(id -> addProfileId(userCache, id));
            }
            if (message.getReplyTo() != null) addProfileId(userCache, message.getReplyTo().getSubjectUserId());
            for (var reader : safeReadBy(message.getReadBy())) addProfileId(userCache, reader == null ? null : reader.getId());
            for (var reaction : safeReactions(message.getReactions())) addProfileId(userCache, reaction == null ? null : reaction.getUserId());
        }
        List<String> ids = new java.util.ArrayList<>(userCache.keySet());
        for (int offset = 0; offset < ids.size(); offset += 1000) {
            for (ProfileSummary user : usersRepository.findByUserIdIn(ids.subList(offset, Math.min(ids.size(), offset + 1000)))) {
                if (user != null && userCache.containsKey(normalizeId(user.getUserId()))) {
                    userCache.putIfAbsent(normalizeId(user.getUserId()), user);
                }
            }
        }
        return userCache;
    }

    public Map<String, ChatMessageDto> viewerMessages(ChatMessage message, Collection<String> members,
            Map<String, Set<String>> restrictions) {
        if (restrictions.isEmpty()) return null;
        var profiles = messageProfiles(List.of(message));
        var views = new java.util.LinkedHashMap<String, ChatMessageDto>();
        restrictions.forEach((viewer, hidden) -> views.put(viewer, toDto(message, viewer, profiles, members, hidden)));
        return views;
    }

    private void addProfileId(Map<String, ProfileSummary> userCache, String userId) {
        String normalized = normalizeId(userId);
        if (StringUtils.hasText(normalized)) userCache.putIfAbsent(normalized, null);
    }

    public ChatMessageDto toDto(ChatMessage message, String viewerUserId) {
        return toDto(message, viewerUserId, null);
    }

    public ChatMessageDto toDto(ChatMessage message, String viewerUserId, Map<String, ProfileSummary> userCache) {
        return toDto(message, viewerUserId, userCache, List.of(), Set.of());
    }

    private ChatMessageDto toDto(ChatMessage message, String viewerUserId, Map<String, ProfileSummary> userCache,
            Collection<String> members, Set<String> hidden) {
        ChatAvatarRecord senderAvatar = message == null ? null : message.getSenderAvatar();
        String senderId = senderAvatar == null ? "" : safeText(senderAvatar.getId());
        ProfileSummary sender = findUser(senderId, userCache);
        boolean deletedSender = isDeletedOrPurgedUser(sender, senderId);
        String senderName = deletedSender ? deletedUserName() : message == null ? "" : safeText(message.getSender());
        String senderInitials = deletedSender ? deletedUserInitials() : senderAvatar == null ? buildInitials(senderId) : safeText(senderAvatar.getInitials());
        String senderGender = deletedSender ? "deleted" : senderAvatar == null ? "man" : normalizeGender(senderAvatar.getGender());
        boolean deleted = StringUtils.hasText(message == null ? "" : message.getDeletedAtIso());
        boolean blocked = hidden.contains(senderId);
        boolean hideProfile = blocked && !(members.contains(senderId) && members.contains(viewerUserId));
        String deletedBy = message == null ? "" : safeText(message.getDeletedByUserId());
        String pinnedBy = message == null ? "" : safeText(message.getPinnedByUserId());
        return new ChatMessageDto(
                message == null ? "" : safeText(message.getId()),
                blocked || message == null ? "" : safeText(message.getClientId()),
                blocked ? "" : senderId,
                hideProfile ? "" : senderName,
                hideProfile ? "" : senderInitials,
                hideProfile ? "" : senderGender,
                hideProfile || "deleted".equals(senderGender) ? "" : resolveUserImageUrl(sender),
                deleted ? "" : presentationText(message, viewerUserId, userCache, members, hidden),
                message == null ? Instant.now().toString() : safeText(message.getSentAtIso()),
                Objects.equals(senderId, normalizeId(viewerUserId)),
                deleted ? List.of() : safeReadBy(message == null ? null : message.getReadBy()).stream()
                        .filter(r -> r != null && !hidden.contains(safeText(r.getId())))
                        .map(readRecord -> toReadAvatarDto(readRecord, userCache))
                        .toList(),
                message == null ? "" : safeText(message.getDeletedAtIso()),
                hidden.contains(deletedBy) ? "" : deletedBy,
                hidden.contains(deletedBy) || message == null ? "" : safeText(message.getDeletedByName()),
                deleted ? "" : message == null ? "" : safeText(message.getEditedAtIso()),
                deleted ? "" : message == null ? "" : safeText(message.getPinnedAtIso()),
                deleted || hidden.contains(pinnedBy) ? "" : pinnedBy,
                deleted ? null : toReplyDto(message == null ? null : message.getReplyTo(),
                        viewerUserId, userCache, members, hidden),
                deleted ? List.of() : safeReactions(message == null ? null : message.getReactions()).stream()
                        .filter(r -> r != null && !hidden.contains(safeText(r.getUserId())))
                        .map(reactionRecord -> toReactionDto(reactionRecord, userCache))
                        .toList(),
                blocked || deleted ? List.of() : safeAttachments(message == null ? null : message.getAttachments()).stream()
                        .filter(a -> a != null && !hidden.contains(safeText(a.getOwnerUserId())))
                        .map(a -> toAttachmentDto(a, userCache, hidden))
                        .toList(),
                hideProfile ? true : null);
    }

    public ChatStreamEvent toStreamEvent(String chatId, ChatMessage message) {
        ChatAvatarRecord senderAvatar = message == null ? null : message.getSenderAvatar();
        String senderId = senderAvatar == null ? "" : safeText(senderAvatar.getId());
        ProfileSummary sender = findUser(senderId);
        boolean deletedSender = isDeletedOrPurgedUser(sender, senderId);
        String senderGender = deletedSender ? "deleted" : senderAvatar == null ? "man" : normalizeGender(senderAvatar.getGender());
        return ChatStreamEvent.message(
                chatId,
                message == null ? "" : safeText(message.getId()),
                message == null ? "" : safeText(message.getClientId()),
                senderId,
                deletedSender ? deletedUserName() : message == null ? "" : safeText(message.getSender()),
                deletedSender ? deletedUserInitials() : senderAvatar == null ? "CH" : safeText(senderAvatar.getInitials()),
                senderGender,
                "deleted".equals(senderGender) ? "" : resolveUserImageUrl(sender),
                presentationText(message, "", null, List.of(), Set.of()),
                message == null ? "" : safeText(message.getSentAtIso()),
                safeReadBy(message == null ? null : message.getReadBy()).stream()
                        .map(this::toReadAvatarDto)
                        .toList(),
                message == null ? "" : safeText(message.getDeletedAtIso()),
                message == null ? "" : safeText(message.getDeletedByUserId()),
                message == null ? "" : safeText(message.getDeletedByName()),
                message == null ? "" : safeText(message.getEditedAtIso()),
                message == null ? "" : safeText(message.getPinnedAtIso()),
                message == null ? "" : safeText(message.getPinnedByUserId()),
                toReplyDto(message == null ? null : message.getReplyTo(), "", null, List.of(), Set.of()),
                safeReactions(message == null ? null : message.getReactions()).stream()
                        .map(this::toReactionDto)
                        .toList(),
                safeAttachments(message == null ? null : message.getAttachments()).stream()
                        .map(this::toAttachmentDto)
                        .toList());
    }

    public ChatReadAvatarDto toReadAvatarDto(ChatReadAvatarRecord record) {
        String userId = record == null ? "" : safeText(record.getId());
        return toReadAvatarDto(record, findUser(userId));
    }

    public ChatReadAvatarDto toReadAvatarDto(ChatReadAvatarRecord record, Map<String, ProfileSummary> userCache) {
        String userId = record == null ? "" : safeText(record.getId());
        return toReadAvatarDto(record, findUser(userId, userCache));
    }

    public ChatReadAvatarDto toReadAvatarDto(ChatReadAvatarRecord record, ProfileSummary user) {
        String userId = record == null ? "" : safeText(record.getId());
        boolean deletedUser = isDeletedOrPurgedUser(user, userId);
        String gender = deletedUser ? "deleted" : record == null ? "man" : normalizeGender(record.getGender());
        return new ChatReadAvatarDto(
                userId,
                deletedUser ? deletedUserInitials() : record == null ? "" : safeText(record.getInitials()),
                gender,
                "deleted".equals(gender) ? "" : resolveUserImageUrl(user));
    }

    public ChatReadAvatarDto emptyReadAvatarDto() {
        return new ChatReadAvatarDto("", "", "man", "");
    }

    public static void applyPreview(Chat chat, ChatMessage latest) {
        chat.setLastMessageId(latest == null ? null : latest.getId());
        chat.setLastMessage(previewText(latest));
        chat.setLastSubjectUserId(previewSubject(latest));
        ChatAvatarRecord sender = latest == null ? null : latest.getSenderAvatar();
        chat.setLastSenderId(sender == null ? "" : safeText(sender.getId()));
    }

    public static String previewSubject(ChatMessage latest) {
        return latest == null || StringUtils.hasText(latest.getDeletedAtIso()) ? null : latest.getSubjectUserId();
    }

    public String summary(ChatMessage message) {
        return previewText(message);
    }

    private static String previewText(ChatMessage message) {
        if (message == null) return "";
        var attachments = message.getAttachments();
        var first = attachments == null || attachments.isEmpty() ? null : attachments.getFirst();
        return previewText(message.getDeletedAtIso(), message.getText(),
                first == null ? null : safeText(first.getType()), first == null ? null : first.getTitle());
    }

    public static String previewText(String deletedAt, String body, String attachmentType, String title) {
        if (StringUtils.hasText(deletedAt)) return "Deleted a message";
        if (StringUtils.hasText(body) || attachmentType == null) return safeText(body);
        String type = attachmentType.toLowerCase(Locale.US);
        return switch (type) {
            case "image" -> "Sent an image";
            case "event" -> "Shared an event";
            case "asset" -> "Shared an asset";
            case "voice" -> "Sent a voice clip";
            case "poll" -> "Created a poll";
            case "link" -> "Shared a link";
            default -> StringUtils.hasText(title) ? safeText(title) : "Shared an attachment";
        };
    }

    private ChatMessageReplyDto toReplyDto(ChatMessageReplyRecord record, String viewer,
            Map<String, ProfileSummary> users, Collection<String> members, Set<String> hidden) {
        if (record == null || !StringUtils.hasText(record.getId())) return null;
        String author = safeText(record.getSenderId());
        boolean hide = hidden.contains(author) && !(members.contains(author) && members.contains(viewer));
        return new ChatMessageReplyDto(
                safeText(record.getId()),
                hide ? "" : safeText(record.getSender()),
                notice(record.getText(), record.getSubjectUserId(), viewer, users, members, hidden));
    }

    private String notice(String action, String id, String viewer, Map<String, ProfileSummary> users,
            Collection<String> members, Set<String> hidden) {
        String subject = safeText(id);
        // Shared stream events have no individual viewer.
        var person = StringUtils.hasText(viewer) ? findUser(subject, users) : null;
        return noticeText(action, subject, person, viewer, members, hidden.contains(subject));
    }

    private ChatMessageReactionDto toReactionDto(ChatMessageReactionRecord record) {
        String userId = record == null ? "" : safeText(record.getUserId());
        return toReactionDto(record, findUser(userId));
    }

    private ChatMessageReactionDto toReactionDto(ChatMessageReactionRecord record, Map<String, ProfileSummary> userCache) {
        String userId = record == null ? "" : safeText(record.getUserId());
        return toReactionDto(record, findUser(userId, userCache));
    }

    private ChatMessageReactionDto toReactionDto(ChatMessageReactionRecord record, ProfileSummary user) {
        String userId = record == null ? "" : safeText(record.getUserId());
        boolean deletedUser = isDeletedOrPurgedUser(user, userId);
        return new ChatMessageReactionDto(
                record == null ? "" : safeText(record.getEmoji()),
                userId,
                deletedUser ? deletedUserName() : record == null ? "" : safeText(record.getUserName()),
                deletedUser ? deletedUserInitials() : record == null ? "" : safeText(record.getUserInitials()),
                deletedUser ? "deleted" : record == null ? "man" : normalizeGender(record.getUserGender()),
                record == null ? "" : safeText(record.getReactedAtIso()));
    }

    private ChatMessageAttachmentDto toAttachmentDto(ChatMessageAttachmentRecord record) {
        return toAttachmentDto(record, null, Set.of());
    }

    private ChatMessageAttachmentDto toAttachmentDto(ChatMessageAttachmentRecord record,
            Map<String, ProfileSummary> users, Set<String> hidden) {
        return new ChatMessageAttachmentDto(
                record == null ? "" : safeText(record.getId()),
                record == null ? "link" : safeText(record.getType()),
                record == null ? "" : safeText(record.getTitle()),
                record == null ? "" : safeText(record.getEntityId()),
                record == null ? "" : safeText(record.getAssetType()),
                record == null ? "" : safeText(record.getOwnerUserId()),
                record == null ? "available" : normalizeAttachmentStatus(record.getStatus()),
                record == null ? "" : safeText(record.getUnavailableReason()),
                record == null ? "" : safeText(record.getSubtitle()),
                record == null ? "" : presentationAttachmentDescription(record, users, hidden),
                record == null ? "" : safeText(record.getUrl()),
                record == null ? "" : safeText(record.getPreviewUrl()),
                record == null ? "" : safeText(record.getMimeType()),
                record == null ? null : record.getSizeBytes());
    }

    private String presentationAttachmentDescription(ChatMessageAttachmentRecord record,
            Map<String, ProfileSummary> users, Set<String> hidden) {
        if (record == null) {
            return "";
        }
        String type = safeText(record.getType()).toLowerCase(Locale.US);
        if (!"poll".equals(type)) {
            return safeText(record.getDescription());
        }
        return maskDeletedPollVotes(record.getDescription(), users, hidden);
    }

    private String maskDeletedPollVotes(String description, Map<String, ProfileSummary> users, Set<String> hidden) {
        String normalizedDescription = safeText(description);
        if (!StringUtils.hasText(normalizedDescription)) {
            return "";
        }
        try {
            Document root = Document.parse(normalizedDescription);
            Object optionsValue = root.get("options");
            if (!(optionsValue instanceof List<?> optionNodes)) {
                return normalizedDescription;
            }
            boolean changed = false;
            for (Object option : optionNodes) {
                if (!(option instanceof Document optionDocument)) {
                    continue;
                }
                Object votesValue = optionDocument.get("votes");
                if (!(votesValue instanceof List<?> voteNodes)) {
                    continue;
                }
                changed |= voteNodes.removeIf(v -> v instanceof Document voter
                        && hidden.contains(Objects.toString(voter.get("userId"), "").trim()));
                for (Object vote : voteNodes) {
                    if (!(vote instanceof Document voteObject)) {
                        continue;
                    }
                    String userId = safeText(Objects.toString(voteObject.get("userId"), ""));
                    if (!StringUtils.hasText(userId) || !isDeletedOrPurgedUser(findUser(userId, users), userId)) {
                        continue;
                    }
                    changed = putIfChanged(voteObject, "name", deletedUserName()) || changed;
                    changed = putIfChanged(voteObject, "initials", deletedUserInitials()) || changed;
                    changed = putIfChanged(voteObject, "gender", "deleted") || changed;
                    changed = putIfChanged(voteObject, "imageUrl", "") || changed;
                }
            }
            return changed ? root.toJson() : normalizedDescription;
        } catch (Exception ignored) {
            return normalizedDescription;
        }
    }

    private boolean putIfChanged(Document node, String key, String value) {
        if (Objects.equals(safeText(Objects.toString(node.get(key), "")), safeText(value))) {
            return false;
        }
        node.put(key, safeText(value));
        return true;
    }

    private ProfileSummary findUser(String userId) {
        if (!StringUtils.hasText(userId)) {
            return null;
        }
        return usersRepository.findByUserId(userId).orElse(null);
    }

    private ProfileSummary findUser(String userId, Map<String, ProfileSummary> userCache) {
        String normalizedUserId = normalizeId(userId);
        if (!StringUtils.hasText(normalizedUserId)) {
            return null;
        }
        if (userCache == null) {
            return findUser(normalizedUserId);
        }
        if (userCache.containsKey(normalizedUserId)) {
            return userCache.get(normalizedUserId);
        }
        ProfileSummary user = findUser(normalizedUserId);
        userCache.put(normalizedUserId, user);
        return user;
    }

    public static String noticeText(String action, String subject, ProfileSummary user, String viewer,
            Collection<String> members, boolean blocked) {
        if (!StringUtils.hasText(subject)) return safeText(action);
        String name = user == null ? "" : safeText(user.getName());
        if (name.isEmpty() || isDeletedOrPurgedUser(user, subject)
                || blocked && !(members.contains(subject) && members.contains(viewer))) {
            name = "A member";
        }
        return name + " " + safeText(action);
    }

    private static boolean isDeletedOrPurgedUser(ProfileSummary user, String userId) {
        if (!StringUtils.hasText(safeText(userId))) {
            return false;
        }
        return user == null
                || "D".equalsIgnoreCase(safeText(user.getStatus()))
                || "deleted".equalsIgnoreCase(safeText(user.getProfileStatus()));
    }

    private String deletedUserName() {
        return "Deleted user";
    }

    private String deletedUserInitials() {
        return "DU";
    }

    public static String resolveUserImageUrl(ProfileSummary user) {
        if (user == null || user.getImages() == null) {
            return "";
        }
        return user.getImages().stream()
                .map(ChatMessageMapper::safeText)
                .filter(StringUtils::hasText)
                .findFirst()
                .orElse("");
    }

    public static String buildInitials(String value) {
        String normalized = safeText(value);
        if (!StringUtils.hasText(normalized)) {
            return "CH";
        }
        String[] parts = normalized.split("\\s+");
        if (parts.length == 1) {
            int end = parts[0].offsetByCodePoints(0, Math.min(2, parts[0].codePointCount(0, parts[0].length())));
            return parts[0].substring(0, end).toUpperCase(Locale.US);
        }
        return new StringBuilder().appendCodePoint(parts[0].codePointAt(0))
                .appendCodePoint(parts[parts.length - 1].codePointAt(0)).toString().toUpperCase(Locale.US);
    }

    private String normalizeGender(String value) {
        String normalized = safeText(value).toLowerCase(Locale.US);
        if ("deleted".equals(normalized)) {
            return "deleted";
        }
        if ("system".equals(normalized)) {
            return "system";
        }
        if (normalized.startsWith("w") || normalized.startsWith("f")) {
            return "woman";
        }
        return "man";
    }

    private String presentationText(ChatMessage message, String viewer, Map<String, ProfileSummary> users,
            Collection<String> members, Set<String> hidden) {
        if (message == null) return "";
        if (systemText != null) {
            String text = systemText.forMessage(safeText(message.getId()));
            if (text != null) return text;
        }
        return notice(message.getText(), message.getSubjectUserId(), viewer, users, members, hidden);
    }

    private String normalizeAttachmentStatus(String value) {
        return "unavailable".equals(safeText(value)) ? "unavailable" : "available";
    }

    private List<ChatReadAvatarRecord> safeReadBy(List<ChatReadAvatarRecord> readBy) {
        return readBy == null ? List.of() : readBy;
    }

    private List<ChatMessageAttachmentRecord> safeAttachments(List<ChatMessageAttachmentRecord> attachments) {
        return attachments == null ? List.of() : attachments;
    }

    private List<ChatMessageReactionRecord> safeReactions(List<ChatMessageReactionRecord> reactions) {
        return reactions == null ? List.of() : reactions;
    }

    private String normalizeId(String value) {
        return value == null ? "" : value.trim();
    }

    private static String safeText(String value) {
        return value == null ? "" : value.trim();
    }
}
