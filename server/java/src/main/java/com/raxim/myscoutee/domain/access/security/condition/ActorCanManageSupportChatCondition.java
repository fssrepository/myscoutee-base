package com.raxim.myscoutee.domain.access.security.condition;

import org.springframework.stereotype.Component;

import com.raxim.myscoutee.domain.access.security.AccessPolicyCondition;
import com.raxim.myscoutee.domain.access.security.AccessPolicyContext;
import com.raxim.myscoutee.domain.access.api.AccessPermissions;

@Component
public class ActorCanManageSupportChatCondition implements AccessPolicyCondition<AccessPermissions> {
    @Override
    public String name() {
        return "actorCanManageSupportChat";
    }

    @Override
    public boolean matches(AccessPolicyContext context, AccessPermissions data) {
        return data.canManageSupportChat(context.resourceId(), context.actorUserId());
    }
}
