package com.raxim.myscoutee.domain.accounts.controller;

import static org.mockito.Mockito.*;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.*;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.*;

import com.raxim.myscoutee.domain.accounts.service.AccountLoginService;
import com.raxim.myscoutee.domain.accounts.service.HomeUserProfileService;
import com.raxim.myscoutee.domain.accounts.service.UserLoginSessionService;
import org.junit.jupiter.api.Tag;
import org.junit.jupiter.api.Test;
import org.springframework.test.web.servlet.setup.MockMvcBuilders;

@Tag("standard")
class AuthProfileBindingTest {
    @Test void sharedRoutesBindTheTemplateProfileAndPreserveCoordinates() throws Exception {
        var profiles = mock(HomeUserProfileService.class);
        var mvc = MockMvcBuilders.standaloneSetup(new AuthController(profiles,
                mock(UserLoginSessionService.class), mock(AccountLoginService.class))).build();

        mvc.perform(post("/auth/me/profile").contentType("application/json")
                .content("""
                        {"id":"member","name":"Alex"}
                        """)).andExpect(status().isOk());
        verify(profiles).saveUserProfile(argThat(value -> "member".equals(value.id()) && "Alex".equals(value.name())));
        mvc.perform(post("/auth/me/profile-ext").contentType("application/json")
                .content("""
                        {"profile":{"id":"member"}}
                        """)).andExpect(status().isOk());
        verify(profiles).saveUserProfileExt(argThat(value -> "member".equals(value.profile().id())));

        mvc.perform(get("/auth/me/profile-ext").param("userId", "member")
                        .param("latitude", "47").param("longitude", "19"))
                .andExpect(status().isOk()).andExpect(header().string("Cache-Control", "no-store"));
        verify(profiles).loadProfileExtById("member", 47d, 19d);
    }
}
