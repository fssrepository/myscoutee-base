package com.raxim.myscoutee.domain.accounts.api;

import java.util.Collection;
import java.util.List;

public interface ProfileDirectory extends JobProfiles, WorkspaceProfile.Lookup {
    WorkspaceProfile findFirstByUserId(String id);
    List<? extends WorkspaceProfile> findByUserIdIn(Collection<String> userIds);
}
