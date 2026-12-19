package dto

type ChatMessageMediaVisibilityDTO struct {
	ChatID       string `json:"chatId" bson:"chatId"`
	DeletedAtISO string `json:"deletedAtIso" bson:"deletedAtIso"`
}
