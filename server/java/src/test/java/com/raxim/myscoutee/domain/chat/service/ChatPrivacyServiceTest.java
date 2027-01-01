package com.raxim.myscoutee.domain.chat.service;

import static org.assertj.core.api.Assertions.*;
import static org.mockito.Mockito.*;

import java.util.ArrayList;
import java.util.Arrays;
import java.util.List;

import org.junit.jupiter.api.Tag;
import org.junit.jupiter.api.Test;
import org.springframework.data.domain.PageRequest;

import com.raxim.myscoutee.domain.chat.document.Chat;
import com.raxim.myscoutee.domain.chat.document.ChatMessage;
import com.raxim.myscoutee.domain.chat.document.ChatMessage.*;
import com.raxim.myscoutee.domain.chat.repository.ChatMessagesRepository;
import com.raxim.myscoutee.domain.chat.repository.SharedChatsRepository;
import com.raxim.myscoutee.domain.media.api.MediaCleanup;

@Tag("standard")
class ChatPrivacyServiceTest {
    private final SharedChatsRepository chats = mock(SharedChatsRepository.class);
    private final ChatMessagesRepository rows = mock(ChatMessagesRepository.class);
    private final MediaCleanup media = mock(MediaCleanup.class);
    private final ChatPrivacyService service = new ChatPrivacyService(chats, rows, media);
    private final PageRequest batch = PageRequest.of(0, 100);

    private Chat room(String owner, String archive) {
        Chat room = new Chat();
        room.setChatId("room");
        room.setOwnerUserId(owner);
        room.setArchivedAtIso(archive);
        room.setLastMessage("before");
        room.setLastMessageId("old");
        room.setDateIso("date");
        return room;
    }

    private ChatMessage message(String id, String sender) {
        ChatMessage m = new ChatMessage();
        m.setId(id);
        m.setChatId("room");
        m.setText("secret");
        if (sender != null) {
            var avatar = new ChatAvatarRecord();
            avatar.setId(sender);
            m.setSenderAvatar(avatar);
        }
        return m;
    }

    private ChatMessageAttachmentRecord attachment(String type, String value) {
        var item = new ChatMessageAttachmentRecord();
        item.setType(type);
        item.setUrl(type);
        item.setPreviewUrl("thumb-" + type);
        item.setDescription(value);
        return item;
    }

    @Test
    void blankIdentityDoesNothingAndEmptyOrInvalidRoomsAreSkipped() {
        service.purgeUserChatActivity(null);
        service.purgeUserChatActivity(" ");
        verifyNoInteractions(chats, rows, media);
        when(chats.findByOwnerUserId("me")).thenReturn(null);
        when(chats.findByMemberIdsContaining("me")).thenReturn(Arrays.asList(null, new Chat()));
        when(rows.findByMessageReadByUserId("me")).thenReturn(null);
        when(rows.findByMessageReactionUserId("me")).thenReturn(Arrays.asList(null, new ChatMessage()));
        service.purgeUserChatActivity(" me ");
        verify(chats, never()).saveAll(any());
        verify(rows, never()).privacyBatch(any(), any(), any());
    }

    @Test
    void onlyLiveRoomsTakeTheLatestPreviewAndOnlyRelatedArchivesAreRedacted() {
        var active = room("me", null);
        active.setMongoId("active");
        active.setMemberIds(List.of(" me ", "peer"));
        var sender = room("a", "cut");
        sender.setLastSenderId(" me ");
        var subject = room("b", "cut");
        subject.setLastSubjectUserId("me");
        var other = room("c", "cut");
        other.setMemberIds(List.of("me"));
        when(chats.findByOwnerUserId("me")).thenReturn(List.of(active));
        when(chats.findByMemberIdsContaining("me")).thenReturn(List.of(active));
        when(chats.findArchivedForPurge("me")).thenReturn(List.of(sender, subject, other));
        when(chats.findByChatId("room")).thenReturn(Arrays.asList(active, null));
        when(rows.findByChatIdOrderBySentAtIsoDesc("room", PageRequest.of(0, 1)))
                .thenReturn(List.of(message("latest", "p")));
        service.purgeUserChatActivity(" me ");
        verify(rows).privacyBatch("room", "", batch);
        verify(chats).saveAll(List.of(active, sender, subject, other));
        verify(chats).saveAll(List.of(active));
        assertThat(active.getOwnerUserId()).isEqualTo("deleted-user");
        assertThat(active.getMemberIds()).containsExactly("peer");
        assertThat(active.getLastMessageId()).isEqualTo("latest");
        assertThat(active.getLastSenderId()).isEqualTo("p");
        for (Chat archive : List.of(sender, subject)) {
            assertThat(archive.getArchivedAtIso()).isEqualTo("cut");
            assertThat(archive.getLastMessageId()).isEqualTo("old");
            assertThat(archive.getDateIso()).isEqualTo("date");
            assertThat(archive.getLastMessage()).isEqualTo("Message unavailable");
            assertThat(archive.getLastSenderId()).isEmpty();
            assertThat(archive.getLastSubjectUserId()).isNull();
        }
        assertThat(other.getLastMessage()).isEqualTo("before");
        assertThat(other.getMemberIds()).isEmpty();
    }

    @Test
    void scrubsPriorTextAndMediaBeforeQuotesAndPreservesEarlierDeletion() {
        var mine = message("a", " me ");
        mine.setPreviousText(List.of(new TextVersion("old", "time")));
        mine.setMessageAttachmentKeys(List.of("old-key"));
        mine.setAttachments(Arrays.asList(null, attachment("image", ""), attachment("voice", ""), attachment("link", "")));
        var deleted = message("b", "me");
        deleted.setDeletedAtIso("before");
        deleted.setDeletedByUserId("other");
        var page = new ArrayList<ChatMessage>();
        page.add(mine);
        while (page.size() < 99) page.add(message("untouched", "p"));
        page.add(deleted);
        when(rows.findByMessageSenderUserId("me")).thenReturn(List.of(mine, deleted));
        when(rows.privacyBatch("room", "", batch)).thenReturn(page);
        when(rows.privacyBatch("room", "b", batch)).thenReturn(Arrays.asList(null, message("c", null)));
        service.purgeUserChatActivity("me");
        var order = inOrder(media, rows);
        for (String ref : List.of("image", "thumb-image", "voice", "thumb-voice"))
            order.verify(media).deletePublicObjectOrThrow(ref);
        verifyNoMoreInteractions(media);
        order.verify(rows).saveAll(List.of(mine, deleted));
        order.verify(rows).privacyBatch("room", "b", batch);
        order.verify(rows).redactReplies("room", List.of("a", "b"), "Deleted user", "Message unavailable");
        assertThat(mine.getPreviousText()).isEmpty();
        assertThat(mine.getMessageAttachmentKeys()).isEmpty();
        assertThat(mine.getText()).isEmpty();
        assertThat(mine.getAttachments()).isEmpty();
        assertThat(mine.getSender()).isEqualTo("Deleted user");
        assertThat(mine.getSenderAvatar().getGender()).isEqualTo("deleted");
        assertThat(mine.getDeletedAtIso()).isNotBlank();
        assertThat(mine.getDeletedByUserId()).isEqualTo("me");
        assertThat(deleted.getDeletedAtIso()).isEqualTo("before");
        assertThat(deleted.getDeletedByUserId()).isEqualTo("other");
    }

    @Test
    void onlyRemovesTheDepartingMembersVotesReceiptsReactionsAndPins() {
        var m = message("peer", "p");
        var me = new ChatReadAvatarRecord();
        me.setId(" me ");
        var keep = new ChatReadAvatarRecord();
        keep.setId("p");
        m.setReadBy(Arrays.asList(null, me, keep));
        var remove = new ChatMessageReactionRecord();
        remove.setUserId("me");
        var stay = new ChatMessageReactionRecord();
        stay.setUserId("p");
        m.setReactions(Arrays.asList(null, remove, stay));
        m.setPinnedByUserId("me");
        m.setPinnedAtIso("now");
        m.setDeletedByUserId("me");
        var poll = attachment(" POLL ", """
                {"options":[null,{},{"votes":[null]},{"votes":[{"userId":" me "},{"userId":"p"}]}]}
                """);
        var other = message("other", null);
        other.setAttachments(Arrays.asList(null, attachment("voice", ""), attachment("poll", ""),
                attachment("poll", "{}"), attachment("poll", "bad-me"), attachment("poll", "{'me':1}"),
                attachment("poll", "{'me':1,'options':[]}")));
        var escaped = attachment("poll", """
                {"options":[{"votes":[{"userId":"\\u006de","initials":"private"},{"userId":"p"}]}]}
                """);
        assertThat(escaped.getDescription()).doesNotContain("me");
        m.setAttachments(List.of(poll, escaped));
        when(rows.findByPollVoterUserId("me")).thenReturn(List.of(m));
        when(rows.privacyBatch("room", "", batch)).thenReturn(List.of(m, other));
        service.purgeUserChatActivity("me");
        verify(rows).saveAll(List.of(m));
        assertThat(m.getReadBy()).containsExactly(keep);
        assertThat(m.getReactions()).containsExactly(stay);
        assertThat(m.getPinnedByUserId()).isNull();
        assertThat(m.getPinnedAtIso()).isNull();
        assertThat(m.getDeletedByName()).isEqualTo("Deleted user");
        assertThat(m.getText()).isEqualTo("secret");
        assertThat(poll.getDescription()).doesNotContain(" me ").contains("p");
        assertThat(escaped.getDescription()).doesNotContain("private").contains("p");
        assertThat(m.getPollVoterUserIds()).containsExactly("p");
    }

    @Test
    void erasesLegacyNumericVotersWithoutRemovingSimilarIds() {
        var poll = attachment("poll", "{options:[{votes:[{userId:1,name:'private'},{userId:11}]}]}");
        assertThat(ChatMessage.removePollVoter(poll, "1")).isTrue();
        assertThat(poll.getDescription()).doesNotContain("private").contains("11");
        assertThat(ChatMessage.removePollVoter(poll, "1")).isFalse();
    }

    @Test
    void toleratesAbsentCollectionsOnOldMessagesAndClearsEmptyRoomPreviews() {
        var active = spy(room("peer", null));
        doReturn(null).when(active).getMemberIds();
        var mine = spy(message("mine", "me"));
        doReturn(null).when(mine).getAttachments();
        var legacy = spy(message("peer", null));
        doReturn(null).when(legacy).getAttachments();
        doReturn(null).when(legacy).getReadBy();
        doReturn(null).when(legacy).getReactions();
        when(rows.findByMessageSenderUserId("me")).thenReturn(List.of(mine));
        when(rows.privacyBatch("room", "", batch)).thenReturn(List.of(mine, legacy));
        when(chats.findByChatId("room")).thenReturn(List.of(active));
        service.purgeUserChatActivity("me");
        verifyNoInteractions(media);
        verify(rows).saveAll(List.of(mine));
        assertThat(active.getLastMessage()).isEmpty();
        assertThat(active.getLastSenderId()).isEmpty();
        assertThat(active.getLastMessageId()).isNull();
    }

    @Test
    void failedMediaDeletionStopsBeforeSavingOrRedactingQuotes() {
        var m = message("m", "me");
        m.setAttachments(List.of(attachment("image", "")));
        when(rows.findByMessageSenderUserId("me")).thenReturn(List.of(m));
        when(rows.privacyBatch("room", "", batch)).thenReturn(List.of(m));
        doThrow(new IllegalStateException("storage")).when(media).deletePublicObjectOrThrow("image");
        assertThatThrownBy(() -> service.purgeUserChatActivity("me")).hasMessage("storage");
        verify(rows, never()).saveAll(any());
        verify(rows, never()).redactReplies(any(), any(), any(), any());
    }
}
