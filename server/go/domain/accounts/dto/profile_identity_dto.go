package dto

type ProfileIdentityDTO struct {
	UserID           string `json:"userId" bson:"userId"`
	AccountUserID    string `json:"accountUserId" bson:"accountUserId"`
	WorkspaceGroupID string `json:"workspaceGroupId" bson:"workspaceGroupId"`
}
