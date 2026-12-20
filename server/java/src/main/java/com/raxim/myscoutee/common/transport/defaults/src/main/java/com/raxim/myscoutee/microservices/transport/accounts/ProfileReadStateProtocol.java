package com.raxim.myscoutee.microservices.transport.accounts;



public final class ProfileReadStateProtocol extends ProfileReadStateQueries {
    private ProfileReadStateProtocol() {}
    public static String[] paths() { return new String[]{COUNTERS}; }
}
