package api

import "context"

type ChatPresence interface {
	IsUserConnected(ctx context.Context, chatId string, userId string) (bool, error)
}
