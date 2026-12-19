package com.raxim.myscoutee.domain.accounts.api;

/** Profile fields used for Firebase account creation and provider linking. */
public interface FirebaseProfile extends EmailProfile {
    String getFirebaseUid();
    String getGoogleId();
    String getFacebookId();
    String getDeletedAtIso();
    String getHostTier();
    String getStatusText();
    String getInitials();
    boolean isOperator();

    void setMongoId(String id);
    void setSyncKey(String key);
    void setUserId(String id);
    void setEmail(String email);
    void setFirebaseUid(String uid);
    void setGoogleId(String id);
    void setFacebookId(String id);
    void setName(String name);
    void setInitials(String initials);
    void setGender(String gender);
    void setStatus(String status);
    void setProfileStatus(String status);
    void setCompletion(Integer completion);
    void setProfileFormVersion(Integer version);
    void setDeletedAtIso(String timestamp);
    void setOperator(Boolean operator);
    void setHostTier(String tier);
    void setStatusText(String statusText);
}
