package dto

import "github.com/fssrepository/myscoutee-base/server/go/domain/chat/api"

type ChatDirectoryEntryDTO struct {
	Unread             *int32                `json:"unread,omitempty" bson:"unread,omitempty"`
	Title              string                `json:"title" bson:"title"`
	ChatID             string                `json:"chatId" bson:"chatId"`
	OwnerID            string                `json:"ownerId" bson:"ownerId"`
	OwnerUserID        string                `json:"ownerUserId" bson:"ownerUserId"`
	ChannelType        string                `json:"channelType" bson:"channelType"`
	SupportBaseGroupID string                `json:"supportBaseGroupId" bson:"supportBaseGroupId"`
	MemberIDs          []string              `json:"memberIds" bson:"memberIds"`
	SupportCase        *ChatSupportStatusDTO `json:"supportCase,omitempty" bson:"supportCase,omitempty"`
}

func DirectoryEntry(c api.Chat) ChatDirectoryEntryDTO {
	v := ChatDirectoryEntryDTO{Unread: c.Unread, Title: c.Title, ChatID: c.ChatID, OwnerID: c.OwnerID, OwnerUserID: c.OwnerUserID, ChannelType: c.ChannelType, SupportBaseGroupID: c.SupportBaseGroupID, MemberIDs: append([]string{}, c.MemberIDs...)}
	if c.SupportCase != nil {
		v.SupportCase = &ChatSupportStatusDTO{Status: c.SupportCase.Status}
	}
	return v
}
