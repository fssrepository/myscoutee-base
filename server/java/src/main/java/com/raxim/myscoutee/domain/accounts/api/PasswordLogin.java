package com.raxim.myscoutee.domain.accounts.api;

import org.springframework.security.core.userdetails.UserDetails;

public interface PasswordLogin {
    UserDetails authenticate(String email, String password);
}
