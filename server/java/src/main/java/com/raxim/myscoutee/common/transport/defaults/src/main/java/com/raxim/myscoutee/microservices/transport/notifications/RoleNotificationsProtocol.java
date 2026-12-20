package com.raxim.myscoutee.microservices.transport.notifications;

public final class RoleNotificationsProtocol extends RolePublications {
    private RoleNotificationsProtocol() {}
    public static String[] paths() { return new String[]{RELEASE}; }

}
