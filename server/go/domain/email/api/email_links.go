package api

import "context"

type Links interface {
	BaseURL(context.Context) (string, error)
}
