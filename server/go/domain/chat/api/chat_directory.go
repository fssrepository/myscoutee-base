package api

import (
	"context"

	"github.com/fssrepository/myscoutee-base/server/go/domain/chat/document"
)

const ChatCollection = "chats"

type Chat struct {
	CreatedBy           string                      `json:"-" bson:"createdBy,omitempty"`
	CreatedAtISO        string                      `json:"-" bson:"createdAtIso,omitempty"`
	GroupCreatedBy      string                      `json:"-" bson:"groupCreatedBy,omitempty"`
	GroupCreatedAtISO   string                      `json:"-" bson:"groupCreatedAtIso,omitempty"`
	InvitedByUserID     string                      `json:"-" bson:"invitedByUserId,omitempty"`
	InvitedAtISO        string                      `json:"-" bson:"invitedAtIso,omitempty"`
	ArchivedAtISO       string                      `json:"-" bson:"archivedAtIso,omitempty"`
	ContactGroup        bool                        `json:"contactGroup,omitempty" bson:"contactGroup,omitempty"`
	MongoID             string                      `json:"mongoId" bson:"_id"`
	ChatID              string                      `json:"chatId" bson:"id"`
	OwnerUserID         string                      `json:"ownerUserId" bson:"ownerUserId"`
	SupportBaseGroupID  string                      `json:"supportBaseGroupId" bson:"supportBaseGroupId"`
	Avatar              string                      `json:"avatar" bson:"avatar"`
	Title               string                      `json:"title" bson:"title"`
	LastSubjectUserID   string                      `json:"-" bson:"lastSubjectUserId,omitempty"`
	LastMessageID       string                      `json:"-" bson:"lastMessageId,omitempty"`
	LastMessage         string                      `json:"lastMessage" bson:"lastMessage"`
	LastSenderID        string                      `json:"lastSenderId" bson:"lastSenderId"`
	PendingMemberIDs    []string                    `json:"-" bson:"pendingMemberIds,omitempty"`
	MemberIDs           []string                    `json:"memberIds" bson:"memberIds"`
	Unread              *int32                      `json:"unread,omitempty" bson:"unread,omitempty"`
	DateISO             string                      `json:"dateIso" bson:"dateIso"`
	ContextStartAtISO   string                      `json:"contextStartAtIso" bson:"contextStartAtIso"`
	ContextEndAtISO     string                      `json:"contextEndAtIso" bson:"contextEndAtIso"`
	ChannelType         string                      `json:"channelType" bson:"channelType"`
	OwnerID             string                      `json:"ownerId" bson:"ownerId"`
	EventID             string                      `json:"eventId" bson:"eventId"`
	OwnerStatus         string                      `json:"ownerStatus" bson:"ownerStatus"`
	Revision            *int64                      `json:"revision,omitempty" bson:"revision,omitempty"`
	SubEventID          string                      `json:"subEventId" bson:"subEventId"`
	CaseOfferID         string                      `json:"caseOfferId" bson:"caseOfferId"`
	GroupID             string                      `json:"groupId" bson:"groupId"`
	DistanceKm          *float64                    `json:"distanceKm,omitempty" bson:"distanceKm,omitempty"`
	DistanceMetersExact *int32                      `json:"distanceMetersExact,omitempty" bson:"distanceMetersExact,omitempty"`
	SupportCase         *document.SupportCaseRecord `json:"supportCase,omitempty" bson:"supportCase,omitempty"`
	Messages            []document.ChatMessage      `json:"messages" bson:"-"`
}

type ChatDirectory interface {
	UnreadVersion(ctx context.Context, owner string) (string, error)
	FindByOwnerUserIDAndChatID(ctx context.Context, ownerId string, chatId string) (*Chat, error)
	FindByChatID(ctx context.Context, chatId string) ([]Chat, error)
	SupportCaseCounts(ctx context.Context, baseGroupId string) (map[string]int32, error)
}
