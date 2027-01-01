package com.raxim.myscoutee.domain.integrations.service;

import com.raxim.myscoutee.domain.accounts.api.ProfileDirectory;
import com.raxim.myscoutee.domain.accounts.api.WorkspaceProfile;
import com.raxim.myscoutee.domain.chat.api.ChatDirectory;
import org.springframework.test.util.ReflectionTestUtils;
import com.raxim.myscoutee.domain.accounts.document.Users;
import com.raxim.myscoutee.domain.administration.api.AdministratorClassification;
import com.raxim.myscoutee.domain.integrations.repository.AdminClientRepository;
import java.util.Optional;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.Tag;
import static org.junit.jupiter.api.Assertions.*;
import static org.mockito.Mockito.*;

@Tag("standard")
class AdminClientServiceTest {
    @Test void rechecksStoredRoleAndAccountStateOnEveryRequest() {
        var users = mock(ProfileDirectory.class);
        var profile = new Users(); profile.setUserId("admin"); profile.setHostTier("Admin"); profile.setProfileStatus("public");
        doReturn(Optional.of(profile)).when(users).findByUserId("admin");
        var access = new AdminClientAccessService(users, new AdministratorClassification() {});
        assertSame(profile, access.requireAdmin("admin"));
        assertThrows(org.springframework.web.server.ResponseStatusException.class, () -> access.requireAdmin("missing"));
        for (String status : new String[]{"blocked", "deleted", "inactive"}) {
            profile.setProfileStatus(status);
            assertThrows(org.springframework.web.server.ResponseStatusException.class, () -> access.requireAdmin("admin"));
        }
        profile.setProfileStatus("public");
        for (String code : new String[]{"B", "D", "I"}) {
            profile.setStatus(code);
            assertThrows(org.springframework.web.server.ResponseStatusException.class, () -> access.requireAdmin("admin"));
        }
        profile.setStatus("A");
        profile.setDeletedAtIso("2026-01-01");
        assertThrows(org.springframework.web.server.ResponseStatusException.class, () -> access.requireAdmin("admin"));
        profile.setDeletedAtIso(null);
        profile.setHostTier("Member");
        assertThrows(org.springframework.web.server.ResponseStatusException.class, () -> access.requireAdmin("admin"));
    }
    @Test void omittedModerationOmitsOnlyItsJsonFieldsAndKeepsTheAdminRead() {
        var repository = mock(AdminClientRepository.class);
        var access = mock(AdminClientAccessService.class);
        when(access.requireAdmin("admin")).thenReturn(new Users());
        when(repository.unreadVersion("admin")).thenReturn("revision");
        var result = new AdminClientService(access, repository, java.util.Optional.empty()).overview("admin");
        var mapper = new tools.jackson.databind.ObjectMapper();
        assertEquals(mapper.readTree("""
                {"unreadMessages":0,"unreadVersion":"revision","failedJobs":0}
                """), mapper.readTree(mapper.writeValueAsString(result)).get("attention"));
        verify(access).requireAdmin("admin");
        verify(repository).unreadVersion("admin");
        verifyNoMoreInteractions(repository);
    }

    @Test void overviewDelegatesUnreadVersionAndOnlyIncludesConfiguredModeration() {
        var access = mock(AdminClientAccessService.class);
        var directory = mock(ChatDirectory.class);
        var repository = new AdminClientRepository();
        ReflectionTestUtils.invokeMethod(repository, "setChatDirectory", directory);
        var user = mock(WorkspaceProfile.class);
        var activity = mock(WorkspaceProfile.ActivityCounts.class);
        var chat = mock(WorkspaceProfile.ChatCounts.class);
        when(access.requireAdmin("owner")).thenReturn(user);
        when(user.getActivities()).thenReturn(activity);
        when(activity.chat()).thenReturn(chat);
        when(chat.all()).thenReturn(9, -1, null);
        when(activity.adminJobs()).thenReturn(3, null, -1);
        when(directory.unreadVersion("owner")).thenReturn("recent", "", "")
                .thenThrow(new org.springframework.dao.DataAccessResourceFailureException("offline"));
        AdminModerationAttention moderation = counts -> {
            assertSame(chat, counts);
            return new AdminModerationAttention.Counts(4, 5, 6);
        };
        var service = new AdminClientService(access, repository, Optional.of(moderation));
        assertEquals(new AdminClientService.Attention(9, "recent", 4L, 5L, 6L, 3),
                service.overview("owner").attention());
        var basic = new AdminClientService(access, repository, Optional.empty());
        for (int i = 0; i < 2; i++) {
            assertEquals(new AdminClientService.Attention(0, "", null, null, null, 0), basic.overview("owner").attention());
        }
        assertThrows(org.springframework.dao.DataAccessResourceFailureException.class, () -> basic.overview("owner"));
    }

    @Test void deniedOwnersDoNotReadCounts() {
        var access = mock(AdminClientAccessService.class); var repository = mock(AdminClientRepository.class);
        when(access.requireAdmin("member")).thenThrow(new org.springframework.web.server.ResponseStatusException(org.springframework.http.HttpStatus.FORBIDDEN));
        assertThrows(org.springframework.web.server.ResponseStatusException.class, () -> new AdminClientService(access, repository, Optional.empty()).overview("member"));
        verifyNoInteractions(repository);
    }
}
