package com.raxim.myscoutee.domain.notifications.controller;

import static org.assertj.core.api.Assertions.assertThatThrownBy;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.verifyNoInteractions;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.post;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.put;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.status;
import static org.mockito.Mockito.when;

import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.extension.ExtendWith;
import org.mockito.Mock;
import org.mockito.junit.jupiter.MockitoExtension;
import org.springframework.dao.DataAccessResourceFailureException;
import org.springframework.http.MediaType;
import org.springframework.test.web.servlet.setup.MockMvcBuilders;
import org.springframework.web.server.ResponseStatusException;

import com.raxim.myscoutee.domain.notifications.dto.NotificationDtos.UserNotificationPreferenceRequestDto;
import com.raxim.myscoutee.domain.notifications.dto.NotificationDtos.UserNotificationsSyncRequestDto;
import com.raxim.myscoutee.domain.notifications.dto.NotificationDtos.UserNotificationSyncBoundaryDto;
import com.raxim.myscoutee.domain.notifications.dto.NotificationDtos.UserNotificationSyncKnownItemDto;
import com.raxim.myscoutee.domain.accounts.api.SelectedProfile;
import com.raxim.myscoutee.domain.notifications.service.UserNotificationService;

@ExtendWith(MockitoExtension.class)
@org.junit.jupiter.api.Tag("standard")
class UserNotificationsControllerTest {
    @Mock
    private UserNotificationService userNotificationService;
    @Mock
    private SelectedProfile homeUserProfileService;

    private UserNotificationsController controller;

    @BeforeEach
    void setUp() {
        controller = new UserNotificationsController(userNotificationService, homeUserProfileService);
    }

    @Test
    void delegatesUsingTheResolvedCurrentUserRatherThanTheRequestedId() {
        when(homeUserProfileService.resolveSelectedUserId("requested-user")).thenReturn("principal-user");

        controller.updatePreferences(
                new UserNotificationPreferenceRequestDto(true),
                "requested-user");

        verify(userNotificationService).updateMutedPreference("principal-user", true);
    }

    @Test
    void rejectsMistypedPreferencesAndReportsUnavailableStorage() throws Exception {
        var http = MockMvcBuilders.standaloneSetup(controller).build();
        for (String body : new String[] { "{}", "{\"muted\":null}", "{\"muted\":0}", "{\"muted\":\"false\"}" }) {
            http.perform(put("/notifications/preferences").contentType(MediaType.APPLICATION_JSON).content(body))
                    .andExpect(status().isBadRequest());
        }
        verifyNoInteractions(userNotificationService);
        when(homeUserProfileService.resolveSelectedUserId(null)).thenReturn("owner");
        when(userNotificationService.updateMutedPreference("owner", false))
                .thenThrow(new DataAccessResourceFailureException("storage"));
        http.perform(put("/notifications/preferences").contentType(MediaType.APPLICATION_JSON)
                        .content("{\"muted\":false,\"userId\":\"other\"}"))
                .andExpect(status().isServiceUnavailable());
        verify(userNotificationService).updateMutedPreference("owner", false);
        controller.updatePreferences(null, null);
        verify(userNotificationService).updateMutedPreference("owner", null);
    }

    @Test
    void syncRejectsInvalidWindowTypesAndPreservesLongRevisions() throws Exception {
        var http = MockMvcBuilders.standaloneSetup(controller).build();
        for (String body : new String[] { "[]", "{\"limit\":\"1\"}", "{\"bucket\":1}", "{\"workspace\":false}",
                "{\"knownItems\":[{\"id\":1}]}", "{\"knownItems\":[{\"revision\":\"1\"}]}",
                "{\"loadedTail\":{\"createdAtIso\":false}}", "{\"knownItems\":{}}" }) {
            http.perform(post("/notifications/sync").contentType(MediaType.APPLICATION_JSON).content(body))
                    .andExpect(status().isBadRequest());
        }
        verifyNoInteractions(userNotificationService);
        when(homeUserProfileService.resolveSelectedUserId(null)).thenReturn("owner");
        http.perform(post("/notifications/sync").contentType(MediaType.APPLICATION_JSON).content("""
                {"bucket":"new","limit":5,"workspace":"g","loadedTail":{"id":"0","createdAtIso":"date"},
                 "knownItems":[{"id":"a","revision":4000000000},{"id":"b","revision":2},{"id":"c"}]}
                """)).andExpect(status().isOk());
        verify(userNotificationService).sync("owner", new UserNotificationsSyncRequestDto("new", 5,
                java.util.List.of(new UserNotificationSyncKnownItemDto("a", 4000000000L),
                        new UserNotificationSyncKnownItemDto("b", 2L), new UserNotificationSyncKnownItemDto("c", null)),
                new UserNotificationSyncBoundaryDto("0", "date"), "g"));
        http.perform(post("/notifications/sync").contentType(MediaType.APPLICATION_JSON).content("{}"))
                .andExpect(status().isOk());
        verify(userNotificationService).sync("owner", new UserNotificationsSyncRequestDto(null, null, null, null));
    }

    @Test
    void pageAndSyncUseTheResolvedOwner() {
        when(homeUserProfileService.resolveSelectedUserId("other")).thenReturn("owner");
        controller.queryPage("all", 4, "cursor", "main", "other");
        verify(userNotificationService).queryPage("owner", "all", 4, "cursor", "main");
        controller.sync(null, "other");
        verify(userNotificationService).sync("owner", null);
    }

    @Test
    void markReadUsesTheSelectedOwner() {
        when(homeUserProfileService.resolveSelectedUserId("other")).thenReturn("owner");
        controller.markRead("notice", "other");
        verify(userNotificationService).markRead("owner", "notice");
    }

    @Test
    void rejectsNotificationAccessWithoutAResolvedCurrentOrDemoUser() {
        when(homeUserProfileService.resolveSelectedUserId(null)).thenReturn(null);

        assertThatThrownBy(() -> controller.queryPage("new", 20, null, null, null))
                .isInstanceOf(ResponseStatusException.class)
                .hasMessageContaining("401 UNAUTHORIZED");
    }
}
