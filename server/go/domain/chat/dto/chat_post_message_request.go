package dto

import (
	"strings"

	"github.com/fssrepository/myscoutee-base/server/go/common/util"
	"github.com/fssrepository/myscoutee-base/server/go/domain/chat/document"
)

type MessageRequest struct {
	Text        string                                 `json:"text"`
	Pinned      bool                                   `json:"pinned"`
	Emoji       string                                 `json:"emoji"`
	ReplyTo     *document.ChatMessageReplyRecord       `json:"replyTo"`
	Attachments []document.ChatMessageAttachmentRecord `json:"attachments"`
}

func (r *MessageRequest) Normalize() {
	trim := strings.TrimSpace
	r.Text = trim(r.Text)
	r.Emoji = trim(r.Emoji)
	if v := r.ReplyTo; v != nil {
		v.ID, v.Sender, v.Text = trim(v.ID), trim(v.Sender), trim(v.Text)
		if v.ID == "" {
			r.ReplyTo = nil
		}
	}
	normalized := make([]document.ChatMessageAttachmentRecord, 0, len(r.Attachments))
	for _, a := range r.Attachments {
		a.Type, a.Title, a.URL, a.PreviewURL = trim(a.Type), trim(a.Title), trim(a.URL), trim(a.PreviewURL)
		if a.Type == "" || (a.Title == "" && a.URL == "" && a.PreviewURL == "") {
			continue
		}
		a.ID = trim(a.ID)
		if a.ID == "" {
			a.ID = util.UUID()
		}
		a.LifecycleRevision = nil
		a.AssetType, a.OwnerUserID, a.EntityID = trim(a.AssetType), trim(a.OwnerUserID), trim(a.EntityID)
		a.Status = trim(a.Status)
		if a.Status != "unavailable" {
			a.Status = "available"
		}
		a.UnavailableReason, a.Subtitle, a.Description, a.MimeType = trim(a.UnavailableReason), trim(a.Subtitle), trim(a.Description), trim(a.MimeType)
		if a.SizeBytes != nil && *a.SizeBytes < 0 {
			*a.SizeBytes = 0
		}
		normalized = append(normalized, a)
	}
	r.Attachments = normalized
}
