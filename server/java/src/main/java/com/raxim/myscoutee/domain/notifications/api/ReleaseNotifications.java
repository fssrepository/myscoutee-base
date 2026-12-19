package com.raxim.myscoutee.domain.notifications.api;

/** Delivery of a verified software release announcement to operators. */
public interface ReleaseNotifications {
    void releaseAvailable(String version);
}
