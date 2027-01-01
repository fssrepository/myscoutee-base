package com.raxim.myscoutee.domain.chat.repository;

import static org.assertj.core.api.Assertions.assertThat;
import static org.mockito.Mockito.CALLS_REAL_METHODS;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.when;

import com.raxim.myscoutee.domain.chat.document.ContactChatAccess;
import java.util.Optional;
import org.junit.jupiter.api.Tag;
import org.junit.jupiter.api.Test;

@Tag("standard")
class ChatRepositoryTest {
    @Test
    void looksUpTheSameIndexedKeysThatMessagesStore() {
        var messages = mock(ChatMessagesRepository.class, CALLS_REAL_METHODS);
        messages.findByMessageAttachmentTypeAndEntityId(" PHOTO ", " AbC ");
        messages.findByMessageSenderUserId(" sender ");
        messages.findByMessageReadByUserId(" reader ");
        messages.findByMessageReactionUserId(" reaction ");
        messages.findByPollVoterUserId(" voter ");
        messages.findByPollVoterUserId(null);
        verify(messages).findByMessageAttachmentKeys("photo:AbC");
        verify(messages).findByMessageSenderUserIds("sender");
        verify(messages).findByMessageReadByUserIds("reader");
        verify(messages).findByMessageReactionUserIds("reaction");
        verify(messages).findByPollVoterUserIds("voter");
        verify(messages).findByPollVoterUserIds("");
    }

    @Test
    void onlyAnApprovedPairGrantsAccessInEitherOrder() {
        var permissions = mock(ContactChatAccessRepository.class, CALLS_REAL_METHODS);
        var key = "1:ab";
        var pending = new ContactChatAccess(key, "a", "b", "a", "pending", "2026-01-01", null, 3L);
        var approved = new ContactChatAccess(key, "a", "b", "a", "approved", "2026-01-01", "2026-01-02", 4L);
        when(permissions.findById(key)).thenReturn(Optional.empty()).thenReturn(Optional.of(pending))
                .thenReturn(Optional.of(approved));
        assertThat(permissions.isApproved("a", "b")).isFalse();
        assertThat(permissions.isApproved("b", "a")).isFalse();
        assertThat(permissions.isApproved("a", "b")).isTrue();
        assertThat(permissions.isApproved("b", "a")).isTrue();
    }
}
