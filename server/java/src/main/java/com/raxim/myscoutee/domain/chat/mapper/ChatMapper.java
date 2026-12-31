package com.raxim.myscoutee.domain.chat.mapper;

import java.util.ArrayList;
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
        if (record == null) {
            return null;
        }
        List<String> memberIds = new ArrayList<>(record.getMemberIds() == null ? List.of() : record.getMemberIds());
        return new ChatDto(
                normalizeId(record.getChatId()),
                safeText(record.getAvatar()),
                safeText(record.getTitle()),
                safeText(record.getLastMessage()),
                safeText(record.getLastSenderId()),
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
                StringUtils.hasText(record.getInvitedByUserId()) && !record.getInvitedByUserId().equals(record.getOwnerUserId())
                        && memberIds.contains(record.getInvitedByUserId()) ? record.getInvitedByUserId() : null);
    }

}
