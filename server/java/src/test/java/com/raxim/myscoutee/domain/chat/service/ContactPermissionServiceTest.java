package com.raxim.myscoutee.domain.chat.service;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;
import static org.mockito.Mockito.*;

import com.raxim.myscoutee.domain.chat.api.ContactPermissions.Change;
import com.raxim.myscoutee.domain.chat.document.ContactChatAccess;
import com.raxim.myscoutee.domain.chat.repository.ContactChatAccessRepository;
import java.util.List;
import java.util.Optional;
import org.junit.jupiter.api.Test;
import org.springframework.dao.DataAccessResourceFailureException;
import org.springframework.dao.DuplicateKeyException;
import org.springframework.dao.OptimisticLockingFailureException;

class ContactPermissionServiceTest {
    private final ContactChatAccessRepository repository = mock(ContactChatAccessRepository.class);
    private final ContactPermissionService permissions = new ContactPermissionService(repository);
    private final String key = permissions.pairId("b", "a");

    private Change change(String status, Long version) {
        return new Change(key, "a", "b", "a", status, "sent", null, version);
    }

    private ContactChatAccess row(String status, Long version) {
        return new ContactChatAccess(key, "a", "b", "a", status, "sent", null, version);
    }

    @Test
    void pairKeysAndLookupsUseTheCanonicalUtf16Order() {
        assertThat(key).isEqualTo("1:ab");
        assertThat(permissions.pairId("\uE000", "😀")).isEqualTo("2:😀\uE000");
        var approved = row("approved", 1L);
        when(repository.findForUser("a")).thenReturn(List.of(approved));
        when(repository.findById(key)).thenReturn(Optional.of(approved));
        assertThat(permissions.findForUser("a")).containsExactly(approved);
        assertThat(permissions.findById(key)).contains(approved);
    }

    @Test
    void allowOnlyAnIdenticalRetryOfTheSamePermissionVersion() {
        var pending = row("pending", 0L);
        var approved = row("approved", 1L);
        var conflict = new OptimisticLockingFailureException("changed");
        when(repository.save(row("pending", null))).thenReturn(pending).thenThrow(new DuplicateKeyException("duplicate"));
        when(repository.save(row("approved", 0L))).thenReturn(approved).thenThrow(conflict);
        when(repository.findById(key)).thenReturn(Optional.of(pending)).thenReturn(Optional.of(approved))
                .thenReturn(Optional.of(row("rejected", 1L))).thenReturn(Optional.of(row("approved", 2L)))
                .thenReturn(Optional.empty());
        var request = change("pending", null);
        var decision = change("approved", 0L);
        assertThat(permissions.save(request)).isSameAs(pending);
        assertThat(permissions.save(request)).isSameAs(pending);
        assertThat(permissions.save(decision)).isSameAs(approved);
        assertThat(permissions.save(decision)).isSameAs(approved);
        for (int i = 0; i < 3; i++)
            assertThatThrownBy(() -> permissions.save(decision)).isSameAs(conflict);
    }

    @Test
    void versionOverflowFailsBeforeSavingAndStorageErrorsAreNotRetried() {
        assertThatThrownBy(() -> permissions.save(change("approved", Long.MAX_VALUE)))
                .isInstanceOf(OptimisticLockingFailureException.class);
        verifyNoInteractions(repository);
        var unavailable = new DataAccessResourceFailureException("storage");
        when(repository.save(row("pending", null))).thenThrow(unavailable);
        assertThatThrownBy(() -> permissions.save(change("pending", null))).isSameAs(unavailable);
        verify(repository, never()).findById(anyString());
    }
}
