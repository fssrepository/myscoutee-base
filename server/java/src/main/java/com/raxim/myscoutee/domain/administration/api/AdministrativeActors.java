package com.raxim.myscoutee.domain.administration.api;

import com.raxim.myscoutee.domain.administration.dto.AdminUserDto;

/** Existing authenticated administrator account resolution; grants no moderation writes. */
public interface AdministrativeActors {
    AdminUserDto resolveAdminActor(String adminUserId);
}
