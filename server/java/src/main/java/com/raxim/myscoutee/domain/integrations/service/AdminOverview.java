package com.raxim.myscoutee.domain.integrations.service;

/** The backend overview adds its own statistics to the owner's attention data. */
public interface AdminOverview<T> {
    T overview(String owner);
}
