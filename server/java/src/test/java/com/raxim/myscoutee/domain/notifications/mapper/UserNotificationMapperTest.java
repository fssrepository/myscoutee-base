package com.raxim.myscoutee.domain.notifications.mapper;

import static org.assertj.core.api.Assertions.assertThat;
import static org.mockito.Mockito.verifyNoInteractions;
import static org.mockito.Mockito.when;

import java.util.List;
import java.util.Map;

import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.extension.ExtendWith;
import org.mockito.Mock;
import org.mockito.junit.jupiter.MockitoExtension;

import com.raxim.myscoutee.domain.notifications.document.UserNotification;
import com.raxim.myscoutee.domain.accounts.api.AccountNotifications;

@ExtendWith(MockitoExtension.class)
@org.junit.jupiter.api.Tag("standard")
class UserNotificationMapperTest {
    @Mock
    private AccountNotifications usersRepository;

    @Test
    void senderProjectionUsesTheCurrentProfileAndFallsBackToStoredText() {
        var mapper = new UserNotificationMapper(usersRepository);
        var row = new UserNotification();
        row.setSenderUserId("sender");
        row.setReadAtIso(" read ");
        row.setRevision(4_000_000_000L);
        row.setOccurrenceCount(0);
        row.setPayload(Map.of("senderName", " old ", "senderAvatarUrl", " /old "));
        var current = new AccountNotifications.Sender("sender", " Alice ", " /photo ");
        var blank = new AccountNotifications.Sender("sender", " ", null);
        when(usersRepository.senders(List.of("sender")))
                .thenReturn(List.of(current, blank, new AccountNotifications.Sender("", "unknown", null)))
                .thenReturn(List.of(blank))
                .thenReturn(List.of());
        var dto = mapper.toDtos(java.util.Arrays.asList(null, row, row)).getFirst();
        assertThat(dto.senderName()).isEqualTo("Alice");
        assertThat(dto.senderAvatarUrl()).isEqualTo("/photo");
        assertThat(dto.readAtIso()).isEqualTo("read");
        assertThat(dto.revision()).isEqualTo(4_000_000_000L);
        assertThat(dto.occurrenceCount()).isOne();
        var fallback = mapper.toDto(row);
        assertThat(fallback.senderName()).isEqualTo("old");
        assertThat(fallback.senderAvatarUrl()).isEqualTo("/old");
        row.setPayload(null);
        assertThat(mapper.toDto(row).senderName()).isNull();
        assertThat(mapper.toDto(new UserNotification()).payload()).isEmpty();
        // Stored BSON null can be populated by field access, bypassing setPayload.
        var legacy = new UserNotification();
        org.springframework.test.util.ReflectionTestUtils.setField(legacy, "payload", null);
        assertThat(mapper.toDto(legacy).payload()).isEmpty();
        assertThat(mapper.toDto(null)).isNull();
        assertThat(mapper.toDtos(null)).isEmpty();
        assertThat(mapper.toDtos(List.of())).isEmpty();
        assertThat(UserNotificationMapper.firstNonBlank((String[]) null)).isNull();
    }

    @Test
    void mapsPageContainingOnlySenderlessSystemNotification() {
        UserNotification notification = new UserNotification();
        notification.setId("notification-1");
        notification.setRecipientUserId("viewer-1");
        notification.setKind("system-update");
        notification.setCategory("user");
        notification.setTitle("System update");
        notification.setMessage("A sender is intentionally absent.");
        notification.setSenderUserId(null);
        notification.setActionPath("/game");
        notification.setSourceType("system");
        notification.setSourceId("system-1");
        notification.setPayload(Map.of("type", "system-update"));
        notification.setCreatedDate("2026-07-30T00:00:00Z");

        var records = new UserNotificationMapper(usersRepository)
                .toDtos(List.of(notification));

        assertThat(records).hasSize(1);
        assertThat(records.getFirst().id()).isEqualTo("notification-1");
        assertThat(records.getFirst().senderUserId()).isNull();
        assertThat(records.getFirst().senderName()).isNull();
        assertThat(records.getFirst().payload())
                .containsEntry("type", "system-update");
        verifyNoInteractions(usersRepository);
    }
}
