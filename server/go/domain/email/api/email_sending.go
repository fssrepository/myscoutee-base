package api

import "context"

type Sending interface {
	Enabled(context.Context) (bool, error)
	Send(context.Context, EmailSendRequest) (EmailSendResult, error)
}
