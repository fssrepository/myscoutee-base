package com.raxim.myscoutee.domain.access.api;

public interface MediaReadPolicy {
    boolean canRead(String viewer, String key);
}
