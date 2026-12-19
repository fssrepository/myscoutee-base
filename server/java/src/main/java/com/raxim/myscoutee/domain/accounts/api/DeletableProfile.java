package com.raxim.myscoutee.domain.accounts.api;

/** Fields updated when the accounts owner schedules an account for deletion. */
public interface DeletableProfile extends EmailProfile {
    java.util.List<String> getImages();
    Boolean getAccountPurgePendingCounterTracked();
    String getPreviousProfileStatus();
    void setStatus(String status);
    void setProfileStatus(String status);
    void setPreviousProfileStatus(String status);
    String getDeletedAtIso();
    void setDeletedAtIso(String timestamp);
    void setAccountPurgePendingCounterTracked(Boolean tracked);
}
