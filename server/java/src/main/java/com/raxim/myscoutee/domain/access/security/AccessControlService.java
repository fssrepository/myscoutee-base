package com.raxim.myscoutee.domain.access.security;

import com.raxim.myscoutee.domain.access.api.AccessPermissions;
import java.util.List;
import org.springframework.stereotype.Service;
import com.raxim.myscoutee.domain.platform.api.RuntimeConfiguration;
import com.raxim.myscoutee.domain.access.repository.AccessGrantsRepository;
import com.raxim.myscoutee.domain.access.repository.AccessPolicyDefinitionsRepository;

@Service("accessControl")
public class AccessControlService extends AccessRules<AccessPermissions> {
    public AccessControlService(
            AccessGrantsRepository accessGrantsRepository,
            AccessPolicyDefinitionsRepository accessPolicyDefinitionsRepository,
            RuntimeConfiguration configProperties,
            List<AccessPolicyCondition<? super AccessPermissions>> conditions,
            ChatPolicyFacts chatPolicyFacts) {
        super(AccessPermissions.class, accessGrantsRepository, accessPolicyDefinitionsRepository,
                configProperties, conditions, chatPolicyFacts);
    }
}
