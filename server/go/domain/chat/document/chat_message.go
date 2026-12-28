package document

import (
	"encoding/json"
	"fmt"
	"strings"

	"github.com/fssrepository/myscoutee-base/server/go/common/util"
)

type ChatAvatarRecord struct {
	ID       string `json:"id" bson:"id"`
	Initials string `json:"initials" bson:"initials"`
	Gender   string `json:"gender" bson:"gender"`
}

const ChatMessageCollection = "chatMessages"

// The original text is valid from sentAtIso. Later versions start at editedAtIso.
type ChatMessageText struct {
	Text        string `bson:"text"`
	EditedAtISO string `bson:"editedAtIso,omitempty"`
}

type ChatMessage struct {
	PreviousText           []ChatMessageText             `json:"-" bson:"previousText,omitempty"`
	SubjectUserID          string                        `json:"-" bson:"subjectUserId,omitempty"`
	MongoID                string                        `json:"mongoId" bson:"_id"`
	ChatID                 string                        `json:"chatId" bson:"chatId"`
	ID                     string                        `json:"id" bson:"id"`
	ClientID               string                        `json:"clientId" bson:"clientId"`
	Sender                 string                        `json:"sender" bson:"sender"`
	SenderAvatar           *ChatAvatarRecord             `json:"senderAvatar,omitempty" bson:"senderAvatar,omitempty"`
	Text                   string                        `json:"text" bson:"text"`
	Time                   string                        `json:"time" bson:"time"`
	SentAtISO              string                        `json:"sentAtIso" bson:"sentAtIso"`
	Mine                   *bool                         `json:"mine,omitempty" bson:"mine,omitempty"`
	ReadBy                 []ChatReadAvatarRecord        `json:"readBy" bson:"readBy"`
	DeletedAtISO           string                        `json:"deletedAtIso" bson:"deletedAtIso"`
	DeletedByUserID        string                        `json:"deletedByUserId" bson:"deletedByUserId"`
	DeletedByName          string                        `json:"deletedByName" bson:"deletedByName"`
	EditedAtISO            string                        `json:"editedAtIso" bson:"editedAtIso"`
	PinnedAtISO            string                        `json:"pinnedAtIso" bson:"pinnedAtIso"`
	PinnedByUserID         string                        `json:"pinnedByUserId" bson:"pinnedByUserId"`
	ReplyTo                *ChatMessageReplyRecord       `json:"replyTo,omitempty" bson:"replyTo,omitempty"`
	Reactions              []ChatMessageReactionRecord   `json:"reactions" bson:"reactions"`
	Attachments            []ChatMessageAttachmentRecord `json:"attachments" bson:"attachments"`
	MessageSenderUserIDs   []string                      `json:"messageSenderUserIds" bson:"messageSenderUserIds"`
	MessageReadByUserIDs   []string                      `json:"messageReadByUserIds" bson:"messageReadByUserIds"`
	MessageReactionUserIDs []string                      `json:"messageReactionUserIds" bson:"messageReactionUserIds"`
	MessageAttachmentKeys  []string                      `json:"messageAttachmentKeys" bson:"messageAttachmentKeys"`
	PollVoterUserIDs       []string                      `json:"pollVoterUserIds" bson:"pollVoterUserIds"`
}

type ChatMessageAttachmentRecord struct {
	LifecycleRevision *int64 `json:"lifecycleRevision,omitempty" bson:"lifecycleRevision,omitempty"`
	ID                string `json:"id" bson:"id"`
	Type              string `json:"type" bson:"type"`
	Title             string `json:"title" bson:"title"`
	EntityID          string `json:"entityId" bson:"entityId"`
	AssetType         string `json:"assetType" bson:"assetType"`
	OwnerUserID       string `json:"ownerUserId" bson:"ownerUserId"`
	Status            string `json:"status" bson:"status"`
	UnavailableReason string `json:"unavailableReason" bson:"unavailableReason"`
	Subtitle          string `json:"subtitle" bson:"subtitle"`
	Description       string `json:"description" bson:"description"`
	URL               string `json:"url" bson:"url"`
	PreviewURL        string `json:"previewUrl" bson:"previewUrl"`
	MimeType          string `json:"mimeType" bson:"mimeType"`
	SizeBytes         *int64 `json:"sizeBytes,omitempty" bson:"sizeBytes,omitempty"`
}

type ChatMessageReactionRecord struct {
	Emoji        string `json:"emoji" bson:"emoji"`
	UserID       string `json:"userId" bson:"userId"`
	UserName     string `json:"userName" bson:"userName"`
	UserInitials string `json:"userInitials" bson:"userInitials"`
	UserGender   string `json:"userGender" bson:"userGender"`
	ReactedAtISO string `json:"reactedAtIso" bson:"reactedAtIso"`
}

type ChatMessageReplyRecord struct {
	SubjectUserID string `json:"-" bson:"subjectUserId,omitempty"`
	SenderID      string `json:"-" bson:"senderId,omitempty"`
	ID            string `json:"id" bson:"id"`
	Sender        string `json:"sender" bson:"sender"`
	Text          string `json:"text" bson:"text"`
}

type ChatReadAvatarRecord struct {
	ID       string `json:"id" bson:"id"`
	Initials string `json:"initials" bson:"initials"`
	Gender   string `json:"gender" bson:"gender"`
}

func MessageID(chat, id string) string {
	if id = strings.TrimSpace(id); id == "" {
		id = util.UUID()
	}
	return "chat-message:" + strings.TrimSpace(chat) + ":" + id
}

func AttachmentKey(kind, id string) string {
	kind = strings.ToLower(strings.TrimSpace(kind))
	id = strings.TrimSpace(id)
	if id == "" || kind == "" {
		return ""
	}
	return kind + ":" + id
}

func (m *ChatMessage) RefreshMessageSearchFields() {
	var senders, readers, reactions, keys, voters []string
	if m.SenderAvatar != nil {
		senders = append(senders, m.SenderAvatar.ID)
	}
	for _, v := range m.ReadBy {
		readers = append(readers, v.ID)
	}
	for _, v := range m.Reactions {
		reactions = append(reactions, v.UserID)
	}
	for _, v := range m.Attachments {
		keys = append(keys, AttachmentKey(v.Type, v.EntityID))
		if !strings.EqualFold(strings.TrimSpace(v.Type), "poll") {
			continue
		}
		var poll map[string]any
		if json.Unmarshal([]byte(v.Description), &poll) != nil {
			continue
		}
		opts, _ := poll["options"].([]any)
		for _, opt := range opts {
			row, _ := opt.(map[string]any)
			votes, _ := row["votes"].([]any)
			for _, vote := range votes {
				entry, _ := vote.(map[string]any)
				if id := entry["userId"]; id != nil {
					voters = append(voters, fmt.Sprint(id))
				}
			}
		}
	}
	m.MessageSenderUserIDs = util.DistinctIDs(senders)
	m.MessageReadByUserIDs = util.DistinctIDs(readers)
	m.MessageReactionUserIDs = util.DistinctIDs(reactions)
	m.MessageAttachmentKeys = util.DistinctIDs(keys)
	m.PollVoterUserIDs = util.DistinctIDs(voters)
}
