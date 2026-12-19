package service

import "github.com/fssrepository/myscoutee-base/server/go/domain/platform/api"

// Firebase receives the original device token. The ios: prefix is internal to the outbox.
func appleAlert(message api.PushMessage, token string) record {
	p := message.WebPush
	return record{"token": token, "data": message.Data, "apns": record{
		"headers": record{"apns-push-type": "alert", "apns-priority": "10"},
		"payload": record{"aps": record{"alert": record{"title": p.Title, "body": p.Body}, "sound": "default"}},
	}}
}
