package com.raxim.myscoutee.domain.access.security;

import com.raxim.myscoutee.domain.access.api.AccessPermissions;

import java.util.List;

public class AccessPolicy<P extends AccessPermissions> {
    private final String policyKey;
    private final String permission;
    private final String resourceType;
    private final List<AccessPolicyCondition<? super P>> required;
    private final List<AccessPolicyCondition<? super P>> anyOf;

    public AccessPolicy(
            String policyKey,
            String permission,
            String resourceType,
            List<AccessPolicyCondition<? super P>> required,
            List<AccessPolicyCondition<? super P>> anyOf) {
        this.policyKey = policyKey;
        this.permission = permission;
        this.resourceType = resourceType;
        this.required = required == null ? List.of() : List.copyOf(required);
        this.anyOf = anyOf == null ? List.of() : List.copyOf(anyOf);
    }

    public String policyKey() {
        return policyKey;
    }

    public String permission() {
        return permission;
    }

    public String resourceType() {
        return resourceType;
    }

    public boolean allows(String actorUserId, String subjectUserId, String resourceId, P data) {
        return allows(new AccessPolicyContext(actorUserId, subjectUserId, permission, resourceType, resourceId), data);
    }

    public boolean allows(AccessPolicyContext context, P data) {
        for (AccessPolicyCondition<? super P> condition : required) {
            if (!condition.matches(context, data)) {
                return false;
            }
        }
        if (anyOf.isEmpty()) {
            return true;
        }
        for (AccessPolicyCondition<? super P> condition : anyOf) {
            if (condition.matches(context, data)) {
                return true;
            }
        }
        return false;
    }
}
