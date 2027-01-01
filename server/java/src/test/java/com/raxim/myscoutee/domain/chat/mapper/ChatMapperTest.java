package com.raxim.myscoutee.domain.chat.mapper;

import static org.assertj.core.api.Assertions.assertThat;
import static org.mockito.Mockito.*;

import com.raxim.myscoutee.domain.accounts.api.ProfileSummary;
import com.raxim.myscoutee.domain.chat.document.Chat;
import com.raxim.myscoutee.domain.chat.dto.ConversationDtos.ChatMemberDto;
import com.raxim.myscoutee.domain.chat.dto.ConversationDtos.ChatSupportCaseAssigneeDto;
import com.raxim.myscoutee.domain.chat.dto.ConversationDtos.ChatSupportCaseDto;
import java.util.Arrays;
import java.util.List;
import java.util.Map;
import java.util.Set;
import org.junit.jupiter.api.Test;

class ChatMapperTest {
    private final ChatMapper mapper = new ChatMapper();

    @Test void supportCasesExposeOnlyNormalizedStatusAssigneeAndTime() {
        var room = new Chat();
        assertThat(mapper.toDto(null)).isNull();
        assertThat(mapper.toDto(room).supportCase()).isNull();
        var pending = new ChatSupportCaseDto("pending", null, "");
        room.setChatId(" c-support-admin-42 ");
        assertThat(mapper.toDto(room).supportCase()).isEqualTo(pending);
        room.setChatId("room");
        room.setChannelType(" SUPPORTCASE ");
        assertThat(mapper.toDto(room).supportCase()).isEqualTo(pending);
        room.setChannelType(null);
        var record = new Chat.SupportCaseRecord();
        room.setSupportCase(record);
        record.setStatus("other");
        assertThat(mapper.toDto(room).supportCase()).isEqualTo(pending);
        var agent = new Chat.SupportCaseAssigneeRecord();
        record.setAssignee(agent);
        agent.setUserId("  ");
        assertThat(mapper.toDto(room).supportCase()).isEqualTo(pending);
        agent.setUserId(" a ");
        agent.setName(" Ada ");
        agent.setInitials(" A ");
        record.setUpdatedAtIso(" now ");
        for (String status : List.of("warned", "picked", "solved", "blocked")) {
            record.setStatus(" " + status.toUpperCase(java.util.Locale.ROOT) + " ");
            assertThat(mapper.toDto(room).supportCase()).isEqualTo(new ChatSupportCaseDto(status,
                    new ChatSupportCaseAssigneeDto("a", "Ada", "A"), "now"));
        }
    }

    @Test void ownerMapAndInviterUseOnlyVisibleRoomMembers() {
        var room = new Chat();
        room.setOwnerId(" owner ");
        room.setOwnerUserId("viewer");
        room.setMemberIds(List.of("viewer", "a"));
        room.setContactGroup(true);
        room.setOwnerStatus(" joined ");
        room.setRevision(0L);
        room.setUnread(-1);
        assertThat(mapper.toMap(null)).isEmpty();
        var mapped = mapper.toMap(Arrays.asList(null, new Chat(), room));
        assertThat(mapped).containsOnlyKeys("owner");
        var entry = mapped.get("owner");
        assertThat(entry.revision()).isEqualTo(1L);
        assertThat(entry.unread()).isZero();
        room.setRevision(null);
        assertThat(mapper.toDto(room).revision()).isEqualTo(1L);
        room.setRevision(13L);
        assertThat(mapper.toDto(room).revision()).isEqualTo(13L);
        assertThat(entry.contactGroup()).isTrue();
        assertThat(entry.ownerStatus()).isEqualTo("joined");
        for (String id : List.of("viewer", "missing", "a")) {
            room.setInvitedByUserId(id);
            assertThat(mapper.toDto(room).invitedByUserId()).isEqualTo(id.equals("a") ? "a" : null);
        }
        assertThat(mapper.toDto(room, Map.of(), "other", Set.of()).invitedByUserId()).isNull();
        assertThat(mapper.toDto(room, Map.of(), "viewer", Set.of("a")).invitedByUserId()).isNull();
        var legacy = mock(Chat.class);
        when(legacy.getMemberIds()).thenReturn(null);
        assertThat(mapper.toDto(legacy).memberIds()).isEmpty();
    }

    @Test void memberDetailsSkipUnknownIdsAndUseUnicodeInitialsAndFirstVisibleImage() {
        var profile = mock(ProfileSummary.class);
        assertThat(mapper.toMemberDto(null)).isNull();
        assertThat(mapper.toMemberDto(profile)).isNull();
        when(profile.getUserId()).thenReturn(" a ");
        when(profile.getImages()).thenReturn(null);
        assertThat(mapper.toMemberDto(profile)).isEqualTo(new ChatMemberDto("a", "a", "A", "man", null, "accepted"));
        when(profile.getName()).thenReturn(" 😀 Örs Test ");
        when(profile.getGender()).thenReturn(" WOMAN ");
        when(profile.getImages()).thenReturn(List.of(" ", " icon ", "other"));
        assertThat(mapper.toMemberDto(profile, "pending"))
                .isEqualTo(new ChatMemberDto("a", "😀 Örs Test", "😀Ö", "woman", "icon", "pending"));
        assertThat(mapper.initialsFromText(" ")).isEmpty();
        var people = Map.of("a", profile);
        assertThat(mapper.toMemberDtos(null, people)).isEmpty();
        assertThat(mapper.toMemberDtos(List.of("a"), null)).isEmpty();
        var room = new Chat();
        room.setMemberIds(List.of(" ", "missing", " a "));
        assertThat(mapper.toDto(room, people).members()).containsExactly(mapper.toMemberDto(profile));
        when(profile.getInitials()).thenReturn(" AA ");
        when(profile.getName()).thenReturn(" ");
        assertThat(mapper.toMemberDto(profile).initials()).isEqualTo("AA");
        assertThat(mapper.toDto(room, people).members()).containsExactly(
                new ChatMemberDto("a", "a", "AA", "woman", "icon", "accepted"));
    }
}
