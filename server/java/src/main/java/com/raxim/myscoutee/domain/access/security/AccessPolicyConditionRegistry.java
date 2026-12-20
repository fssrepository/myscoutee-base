package com.raxim.myscoutee.domain.access.security;

import com.raxim.myscoutee.domain.access.api.AccessPermissions;

import java.util.LinkedHashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;

import org.springframework.util.StringUtils;

public class AccessPolicyConditionRegistry<P extends AccessPermissions> {
    private final Map<String, AccessPolicyCondition<? super P>> conditionsByName;

    public AccessPolicyConditionRegistry(List<AccessPolicyCondition<? super P>> conditions) {
        LinkedHashMap<String, AccessPolicyCondition<? super P>> nextConditionsByName = new LinkedHashMap<>();
        for (AccessPolicyCondition<? super P> condition : conditions == null ? List.<AccessPolicyCondition<? super P>>of() : conditions) {
            String normalizedName = normalizeName(condition == null ? null : condition.name());
            if (!StringUtils.hasText(normalizedName)) {
                throw new IllegalArgumentException("Access policy condition name must not be blank.");
            }
            if (nextConditionsByName.putIfAbsent(normalizedName, condition) != null) {
                throw new IllegalArgumentException("Duplicate access policy condition: " + normalizedName);
            }
        }
        this.conditionsByName = Map.copyOf(nextConditionsByName);
    }

    public AccessPolicyCondition<? super P> named(String name) {
        return conditionsByName.get(normalizeName(name));
    }

    private String normalizeName(String name) {
        return name == null ? "" : name.trim().toLowerCase(Locale.ROOT);
    }
}
