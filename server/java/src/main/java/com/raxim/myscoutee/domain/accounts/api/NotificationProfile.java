package com.raxim.myscoutee.domain.accounts.api;

import java.util.List;

/** Account fields used by the local notification adapter. */
public interface NotificationProfile<D extends NotificationProfile.Device> extends JobProfiles.Profile {
    String getAccountUserId();
    default List<String> getBlockedUserIds() { return List.of(); }
    String getStatus();
    String getEmail();
    boolean isOperator();
    String getName();
    List<String> getImages();
    ScoringProfile.Coordinates getLocationCoordinates();
    Preferences getNotificationPreferences();
    List<D> getDevices();
    void setDevices(List<D> devices);

    interface Preferences { Boolean muted(); }
    interface Device extends EmailProfile.Device {
        String getDeviceId();
        String getPlatform();
        String getFirebaseToken();
        String getHuaweiToken();
        default String pushAddress() {
            return PushDestination.of(getFirebaseToken(), getHuaweiToken()).address();
        }
        @Override default boolean hasPushToken() {
            String token = pushAddress();
            return token != null && org.springframework.util.StringUtils.hasText(token.trim());
        }
    }
}
