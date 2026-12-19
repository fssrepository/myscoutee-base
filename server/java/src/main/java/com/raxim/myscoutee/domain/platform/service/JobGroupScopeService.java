package com.raxim.myscoutee.domain.platform.service;

import java.util.ArrayList;
import java.util.Collection;
import java.util.Collections;
import java.util.HashMap;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Optional;
import java.util.Set;
import java.util.stream.Collectors;

import org.springframework.stereotype.Service;

import com.raxim.myscoutee.domain.accounts.api.JobProfiles;
import com.raxim.myscoutee.domain.platform.api.JobAudience;
import com.raxim.myscoutee.domain.platform.api.JobGroupContext;
import com.raxim.myscoutee.domain.platform.api.JobTargetResolver;
import com.raxim.myscoutee.domain.platform.api.JobWorkspaceDirectory;

/** Resolves stored workspace ownership at job boundaries; never accepts an admin-supplied scope. */
@Service
public class JobGroupScopeService implements JobAudience {
    private final JobProfiles profiles;
    private final Optional<JobWorkspaceDirectory> workspaceDirectory;
    private final Map<String, JobTargetResolver> targetResolvers;

    public JobGroupScopeService(JobProfiles profiles,
            Optional<JobWorkspaceDirectory> workspaceDirectory, List<JobTargetResolver> targetResolvers) {
        this.profiles = profiles;
        this.workspaceDirectory = workspaceDirectory;
        var byType = new HashMap<String, JobTargetResolver>();
        for (JobTargetResolver resolver : targetResolvers) {
            String type = resolver.jobTargetType();
            if (type == null || type.isBlank() || "user".equals(type) || byType.putIfAbsent(type, resolver) != null) {
                throw new IllegalStateException("Invalid or duplicate job target resolver: " + type);
            }
        }
        this.targetResolvers = Map.copyOf(byType);
    }

    public String forWorkspace(String workspaceId) {
        return workspaceDirectory.map(directory -> directory.jobGroupForWorkspace(workspaceId)).orElse(null);
    }

    public Map<String, List<String>> usersByGroup(Collection<String> userIds) {
        var selected = profiles.findByUserIdIn(userIds);
        var byId = new HashMap<String, JobProfiles.Profile>();
        selected.forEach(profile -> byId.put(profile.getUserId(), profile));
        var workspaces = workspaces();
        var result = new LinkedHashMap<String, List<String>>();
        for (String userId : userIds) {
            var user = byId.get(userId);
            String workspace = user == null ? null : user.getWorkspaceGroupId();
            String group = workspaces.get(workspace);
            result.computeIfAbsent(group, ignored -> new ArrayList<>()).add(userId);
        }
        return result;
    }

    public String forUser(String userId) {
        var user = profiles.findFirstByUserId(userId);
        return user == null ? JobGroupContext.groupId() : forWorkspace(user.getWorkspaceGroupId());
    }

    public String forTarget(String type, String id) {
        type = type == null ? "" : type.toLowerCase(Locale.ROOT);
        if ("user".equals(type)) return forUser(id);
        JobTargetResolver resolver = targetResolvers.get(type);
        return resolver == null ? JobGroupContext.groupId()
                : resolver.jobGroupForTarget(id, this::forWorkspace, this::forUser);
    }

    private Map<String, String> workspaces() {
        return JobGroupContext.memo("workspaceBaseIds",
                () -> workspaceDirectory.isPresent() ? workspaceDirectory.get().workspaceBaseIds()
                        : Collections.emptyMap());
    }

    @Override
    public WorkspaceScope workspaceScope() {
        var spaces = workspaces();
        String scope = JobGroupContext.groupId();
        return scope == null ? new WorkspaceScope(Set.copyOf(spaces.keySet()), false)
                : new WorkspaceScope(spaces.entrySet().stream().filter(entry -> scope.equals(entry.getValue()))
                    .map(Map.Entry::getKey).collect(Collectors.toSet()), true);
    }
}
