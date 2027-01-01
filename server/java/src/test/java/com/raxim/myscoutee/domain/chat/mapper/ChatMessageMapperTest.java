package com.raxim.myscoutee.domain.chat.mapper;

import com.raxim.myscoutee.domain.accounts.api.ProfileSummary;
import com.raxim.myscoutee.domain.chat.document.ChatMessage;
import com.raxim.myscoutee.domain.chat.document.ChatMessage.ChatMessageAttachmentRecord;
import java.util.*;
import org.bson.Document;
import org.junit.jupiter.api.Test;
import org.springframework.dao.DataAccessResourceFailureException;

import static org.junit.jupiter.api.Assertions.*;
import static org.mockito.Mockito.*;

class ChatMessageMapperTest {
    private final ProfileSummary.Lookup profiles = mock(ProfileSummary.Lookup.class);
    private final ChatMessageMapper mapper = new ChatMessageMapper(profiles, Optional.empty());

    private ChatMessage poll(String description) {
        var item = new ChatMessageAttachmentRecord();
        item.setType(" POLL ");
        item.setDescription(description);
        var message = new ChatMessage();
        message.setId("poll");
        message.setAttachments(List.of(item));
        return message;
    }

    @Test
    void hidesBlockedVotersAndClearsDeletedProfilesWithoutChangingStoredVotes() {
        var raw = """
                {"options":[null,{},{"votes":[null,{},{"userId":1},{"userId":"blocked","name":"Secret"},
                    {"userId":"gone","name":"Old","imageUrl":"old-photo"},{"userId":"keep","name":"Visible"},
                    {"userId":"missing","gender":"deleted"}]}]}
                """.trim();
        var message = poll(raw);
        var gone = mock(ProfileSummary.class);
        when(gone.getStatus()).thenReturn("D");
        var keep = mock(ProfileSummary.class);
        when(keep.getUserId()).thenReturn("keep");
        var cache = new HashMap<String, ProfileSummary>();
        cache.put("gone", gone);
        doReturn(Optional.of(keep)).when(profiles).findByUserId("keep");
        var first = mapper.toDto(message, "viewer", cache);
        assertEquals(first, mapper.toDto(message, "viewer", cache));
        verify(profiles).findByUserId("keep");
        verify(profiles).findByUserId("missing");
        assertTrue(cache.containsKey("missing"));
        doReturn(List.of(keep)).when(profiles).findByUserIdIn(anyCollection());
        var result = mapper.toDtos(List.of(message), "viewer", List.of(), Set.of("blocked")).getFirst();
        var visible = result.attachments().getFirst().description();
        assertFalse(visible.contains("Secret"));
        assertFalse(visible.contains("old-photo"));
        var votes = Document.parse(visible).getList("options", Document.class).get(2).getList("votes", Document.class);
        assertEquals(6, votes.size());
        assertEquals("Visible", votes.get(4).getString("name"));
        assertEquals(1, votes.get(2).getInteger("userId"));
        for (int i : List.of(3, 5)) {
            var vote = votes.get(i);
            assertEquals("Deleted user", vote.getString("name"));
            assertEquals("DU", vote.getString("initials"));
            assertEquals("deleted", vote.getString("gender"));
            assertEquals("", vote.getString("imageUrl"));
        }
        assertEquals(raw, message.getAttachments().getFirst().getDescription());
        assertEquals("deleted", ChatMessageMapper.normalizeGender(" Deleted "));
    }

    @Test
    void malformedDescriptionsArePreservedButLookupFailuresNeverReturnUnfilteredVotes() {
        for (String raw : List.of("", "broken", "{}", "{options:[1,{}, {votes:[{},null,{userId:1}]}]}")) {
            assertEquals(raw, mapper.toDto(poll(raw), "viewer").attachments().getFirst().description());
        }
        verifyNoInteractions(profiles);
        var failure = new DataAccessResourceFailureException("unavailable");
        when(profiles.findByUserId("v")).thenThrow(failure);
        var message = poll("{options:[{votes:[{userId:'v',name:'Private'}]}]}");
        assertSame(failure, assertThrows(DataAccessResourceFailureException.class,
                () -> mapper.toDto(message, "viewer")));
        assertSame(failure, assertThrows(DataAccessResourceFailureException.class,
                () -> mapper.toStreamEvent("room", message)));
    }

    @Test
    void systemTextFallsBackToTheMessageAndLegacyEmptyStreamEntriesStayReadable() {
        var custom = new ChatMessageMapper(profiles, Optional.of(id -> id.equals("known") ? "Localized" : null));
        var message = new ChatMessage();
        message.setText("Fallback");
        message.setAttachments(Collections.singletonList(null));
        assertEquals("Fallback", custom.toDto(message, "viewer").text());
        assertEquals("link", custom.toStreamEvent("room", message).attachments().getFirst().type());
        message.setId("known");
        assertEquals("Localized", custom.toDto(message, "viewer").text());
        assertEquals("Localized", custom.toStreamEvent("room", message).text());
        assertEquals("", custom.toDto(null, "viewer").text());
        assertEquals("", custom.toStreamEvent("room", null).text());
        verifyNoInteractions(profiles);
    }

    @Test
    void incompleteLegacyRecordsHaveEmptyStreamPlaceholdersAndNoPhantomReaders() {
        var message = new ChatMessage();
        message.setReadBy(Collections.singletonList(null));
        message.setReactions(Collections.singletonList(null));
        message.setAttachments(Collections.singletonList(null));
        message.setReplyTo(new ChatMessage.ChatMessageReplyRecord());
        var page = mapper.toDtos(Arrays.asList(null, message), "viewer");
        assertEquals(2, page.size());
        var item = page.getLast();
        assertTrue(item.readBy().isEmpty());
        assertTrue(item.reactions().isEmpty());
        assertTrue(item.attachments().isEmpty());
        assertNull(item.replyTo());
        var event = mapper.toStreamEvent("room", message);
        assertEquals(List.of(mapper.emptyReadAvatarDto()), event.readBy());
        assertEquals("man", event.reactions().getFirst().userGender());
        assertEquals(mapper.emptyReadAvatarDto(), mapper.toReadAvatarDto(null, new HashMap<>()));
        assertEquals("", mapper.summary(message));
        verifyNoInteractions(profiles);
    }

    @Test
    void missingSenderIsAnonymizedAndUnrequestedProfilesAreIgnored() {
        var message = new ChatMessage();
        var sender = new ChatMessage.ChatAvatarRecord();
        sender.setId("gone");
        message.setSenderAvatar(sender);
        message.setSender("Private");
        var event = mapper.toStreamEvent("room", message);
        assertEquals("Deleted user", event.senderName());
        assertEquals("DU", event.senderInitials());
        assertEquals("deleted", event.senderGender());
        assertEquals("", event.senderImageUrl());

        var extra = mock(ProfileSummary.class);
        when(extra.getUserId()).thenReturn("unrelated");
        when(extra.getImages()).thenReturn(null);
        assertEquals("", ChatMessageMapper.resolveUserImageUrl(extra));
        doReturn(Arrays.asList(null, extra)).when(profiles).findByUserIdIn(List.of("gone"));
        assertEquals("Deleted user", mapper.toDtos(List.of(message), "viewer").getFirst().senderName());
        verify(profiles).findByUserIdIn(List.of("gone"));
        assertEquals("woman", ChatMessageMapper.normalizeGender("Woman"));
    }

    @Test
    void persistedNullListsDoNotRestoreOldSearchFields() {
        var legacy = mock(ChatMessage.class, CALLS_REAL_METHODS);
        doReturn(null).when(legacy).getAttachments();
        doReturn(null).when(legacy).getReadBy();
        doReturn(null).when(legacy).getReactions();
        legacy.setMessageSenderUserIds(List.of("former"));
        legacy.setMessageReadByUserIds(List.of("former"));
        legacy.setMessageReactionUserIds(List.of("former"));
        legacy.setMessageAttachmentKeys(List.of("image:file"));
        legacy.setPollVoterUserIds(List.of("former"));
        legacy.refreshMessageSearchFields();
        assertTrue(legacy.getMessageSenderUserIds().isEmpty());
        assertTrue(legacy.getMessageReadByUserIds().isEmpty());
        assertTrue(legacy.getMessageReactionUserIds().isEmpty());
        assertTrue(legacy.getMessageAttachmentKeys().isEmpty());
        assertTrue(legacy.getPollVoterUserIds().isEmpty());
        assertEquals("", mapper.summary(legacy));
        legacy.setMessageSenderUserIds(null);
        legacy.setMessageReadByUserIds(null);
        legacy.setMessageReactionUserIds(null);
        legacy.setMessageAttachmentKeys(null);
        legacy.setPollVoterUserIds(null);
        for (var field : List.of(legacy.getMessageSenderUserIds(), legacy.getMessageReadByUserIds(),
                legacy.getMessageReactionUserIds(), legacy.getMessageAttachmentKeys(), legacy.getPollVoterUserIds())) {
            assertTrue(field.isEmpty());
            field.add("new");
        }
    }
}
