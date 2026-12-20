package com.raxim.myscoutee.domain.access.security;

import com.raxim.myscoutee.domain.access.api.AccessPermissions;

public interface AccessPolicyCondition<P extends AccessPermissions> {
    String name();

    boolean matches(AccessPolicyContext context, P data);
}
