package api

import "context"

type BootstrapAccounts interface {
	LoadOrCreateBootstrapOperator(ctx context.Context, email string) (*AuthenticatedActor, error)
	LoadStoredBootstrapOperator(ctx context.Context, email string) (*AuthenticatedActor, error)
}
