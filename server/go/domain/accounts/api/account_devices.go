package api

import "context"

type AccountDevices interface {
	Register(ctx context.Context, userId string, deviceId string, firebaseToken string, platform string, enabled *bool) error
	Remove(ctx context.Context, userId string, deviceId string, firebaseToken string) error
}
