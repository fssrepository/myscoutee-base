package api

import "context"

type ProfileStatusObserver interface {
	OnProfileStatusChanged(ctx context.Context, userId string) error
}
