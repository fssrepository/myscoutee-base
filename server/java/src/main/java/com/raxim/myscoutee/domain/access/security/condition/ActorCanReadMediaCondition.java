package com.raxim.myscoutee.domain.access.security.condition;

import org.springframework.stereotype.Component;
import com.raxim.myscoutee.domain.access.security.AccessPolicyCondition;
import com.raxim.myscoutee.domain.access.security.AccessPolicyContext;
import com.raxim.myscoutee.domain.access.api.AccessPermissions;
import com.raxim.myscoutee.domain.access.api.MediaReadPolicy;

@Component
public class ActorCanReadMediaCondition implements AccessPolicyCondition<AccessPermissions> {
    private final MediaReadPolicy media;

    public ActorCanReadMediaCondition(MediaReadPolicy media) { this.media = media; }

    @Override public String name() { return "actorCanReadMedia"; }

    @Override public boolean matches(AccessPolicyContext context, AccessPermissions data) {
        return media.canRead(context.actorUserId(), context.resourceId());
    }
}
