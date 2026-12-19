package api

import "context"

type RoleAttention struct {
	ID               string   `json:"id" bson:"id"`
	EntityType       string   `json:"entityType" bson:"entityType"`
	NotificationType string   `json:"notificationType" bson:"notificationType"`
	RecipientUserIDs []string `json:"recipientUserIds" bson:"recipientUserIds"`
}

type RoleAttentionEvents interface {
	EnqueueRoleAttention(ctx context.Context, notification RoleAttention) error
}
