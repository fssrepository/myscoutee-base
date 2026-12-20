package com.raxim.myscoutee.domain.accounts.api;

import java.util.Collection;
import java.util.List;

public interface ProfileSummaries extends ProfileSummary.Lookup {
    long countByUserIdIn(Collection<String> ids);
    List<? extends ProfileSummary> pageByUserIdIn(Collection<String> ids, int offset, int limit);
    List<? extends ProfileSummary> findByProfileStatus(String status);
}
