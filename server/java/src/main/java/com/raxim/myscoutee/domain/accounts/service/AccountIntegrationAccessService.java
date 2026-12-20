package com.raxim.myscoutee.domain.accounts.service;
import org.springframework.stereotype.Service;
import com.raxim.myscoutee.domain.accounts.api.AccountIntegrationAccess;
import com.raxim.myscoutee.domain.accounts.repository.AccountProfiles;
import com.raxim.myscoutee.domain.integrations.dto.IntegrationAccess;
@Service
public class AccountIntegrationAccessService implements AccountIntegrationAccess {
 private final AccountProfiles<?> users;
 public AccountIntegrationAccessService(AccountProfiles<?> users) { this.users=users; }
 public long updateIntegrationAccess(String owner, long revision, IntegrationAccess value) { return users.updateIntegrationAccess(owner,revision,value); }
}
