package com.raxim.myscoutee.domain.chat.mapper;

import java.util.Set;
import java.util.List;
import java.util.Map;
import org.springframework.stereotype.Component;
import org.springframework.util.StringUtils;
import com.raxim.myscoutee.domain.chat.document.Chat;
import com.raxim.myscoutee.domain.accounts.api.ProfileSummary;
import com.raxim.myscoutee.domain.chat.dto.ChatDtos.ChatDto;

@Component
public class ChatMapper extends ChatParticipantMapper<ChatDto> {
    public ChatDto toDto(Chat record) {
        return toDto(record, Map.of());
    }

    @Override
    public ChatDto toDto(Chat record, Map<String, ProfileSummary> usersById) {
        return record == null ? null : toDto(record, usersById, record.getOwnerUserId(), Set.of());
    }

    public ChatDto toDto(Chat record, Map<String, ProfileSummary> usersById, String viewer, Set<String> hidden) {
        List<String> all = record.getMemberIds() == null ? List.of() : record.getMemberIds();
        List<String> memberIds = all.stream().map(this::normalizeId).filter(id -> !hidden.contains(id)).toList();
        String subject = normalizeId(record.getLastSubjectUserId());
        boolean hideLabel = "contact".equals(record.getChannelType()) && memberIds.size() != all.size();
        return new ChatDto(
                normalizeId(record.getChatId()),
                hideLabel ? "" : safeText(record.getAvatar()),
                hideLabel ? "" : safeText(record.getTitle()),
                ChatMessageMapper.noticeText(record.getLastMessage(), subject, usersById.get(subject), viewer, all, hidden.contains(subject)),
                hidden.contains(safeText(record.getLastSenderId())) ? "" : safeText(record.getLastSenderId()),
                memberIds,
                toMemberDtos(memberIds, usersById),
                normalizeCount(record.getUnread()),
                record.getDateIso(),
                record.getContextStartAtIso(),
                record.getContextEndAtIso(),
                record.getChannelType(),
                record.getOwnerId(),
                record.getDistanceKm(),
                record.getDistanceMetersExact(),
                toSupportCaseDto(record),
                StringUtils.hasText(safeText(record.getOwnerStatus())) ? safeText(record.getOwnerStatus()) : null,
                normalizeRevision(record.getRevision()),
                Boolean.TRUE.equals(record.getContactGroup()) ? true : null,
                java.util.Objects.equals(viewer, record.getOwnerUserId())
                        && StringUtils.hasText(record.getInvitedByUserId()) && !record.getInvitedByUserId().equals(record.getOwnerUserId())
                        && memberIds.contains(record.getInvitedByUserId()) ? record.getInvitedByUserId() : null);
    }

}
