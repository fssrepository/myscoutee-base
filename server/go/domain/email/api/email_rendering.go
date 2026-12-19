package api

import "context"

type Rendering interface {
	RenderText(context.Context, string, map[string]string) (string, error)
}
