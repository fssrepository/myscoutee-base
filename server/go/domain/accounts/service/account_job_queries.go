package service

import "go.mongodb.org/mongo-driver/v2/bson"

// Include the group's workspaces, or exclude every registered workspace for the default group.
func (s PurgeScope) WorkspaceCriteria(group *string) bson.M {
	ids := make([]string, 0, len(s.WorkspaceGroups))
	for workspace, owner := range s.WorkspaceGroups {
		if group == nil || owner == *group {
			ids = append(ids, workspace)
		}
	}
	if group == nil {
		return bson.M{"$nin": ids}
	}
	return bson.M{"$in": ids}
}
