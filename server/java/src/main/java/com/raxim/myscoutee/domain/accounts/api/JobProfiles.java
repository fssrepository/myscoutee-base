package com.raxim.myscoutee.domain.accounts.api;

import java.util.Collection;
import java.util.List;

/** Only persisted profile and workspace identifiers are needed for job ownership. */
public interface JobProfiles {
    interface Profile extends WorkspaceIdentity {
        String getUserId();
    }

    Profile findFirstByUserId(String id);
    List<? extends Profile> findByUserIdIn(Collection<String> ids);
}
