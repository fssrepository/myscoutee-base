package api

import "context"

type JobWorkspaceDirectory interface {
	WorkspaceBaseIDs(ctx context.Context) (map[string]string, error)
	JobGroupForWorkspace(ctx context.Context, workspaceId string) (string, error)
}
