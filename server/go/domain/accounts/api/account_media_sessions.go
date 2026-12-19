package api

import "context"

type MediaToken struct {
	Hash string `json:"hash" bson:"hash"`
}

type MediaSessions interface {
	AuthenticateMediaToken(ctx context.Context, user, hash string) (string, error)
	MediaToken(ctx context.Context, user, session string) (*MediaToken, error)
	ReplaceMediaToken(ctx context.Context, user, session, hash string) (bool, error)
}
