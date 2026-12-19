package com.raxim.myscoutee.domain.accounts.api;

import java.util.List;
import org.springframework.security.core.userdetails.UserDetails;

/** Only verified local account principals may create application sessions. */
public interface SessionPrincipal extends UserDetails {
    String getUserId();
    String getEmail();
    boolean isEmailVerified();
    Profile getUser();
    SessionPrincipal forProfile(Profile profile, List<String> authorities);

    interface Profile {
        String getUserId();
        String getName();
        String getInitials();
        List<String> getImages();
    }
}
