package com.raxim.myscoutee.domain.accounts.security.firebase;

import org.springframework.security.core.userdetails.UserDetails;
import com.raxim.myscoutee.domain.accounts.security.firebase.dto.FirebaseCredential;

public interface CredentialAccounts {
    UserDetails loadUserByCredential(FirebaseCredential credential, String link, String currentPage);
}
