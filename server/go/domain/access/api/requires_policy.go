package api

import (
	"context"
	"strings"
)

// Resolve the same request-specific values as @RequiresPolicy at the call site.
// The consuming application's access service owns grant evaluation.
type Policy struct{ Key, Actor, Subject, ResourceID string }
type Requirement struct {
	AnyOf, SkipWhenAuthenticationOptional bool
	Policies                              []Policy
}

type Check func(context.Context, Policy) (bool, error)

func (r Requirement) Allows(ctx context.Context, optional bool, check Check) (bool, error) {
	if optional && r.SkipWhenAuthenticationOptional {
		return true, nil
	}
	if len(r.Policies) == 0 || check == nil {
		return false, nil
	}
	for _, p := range r.Policies {
		p.Actor = strings.TrimSpace(p.Actor)
		p.Subject = strings.TrimSpace(p.Subject)
		p.ResourceID = strings.TrimSpace(p.ResourceID)
		ok, err := check(ctx, p)
		if err != nil {
			return false, err
		}
		if ok == r.AnyOf {
			return ok, nil
		}
	}
	return !r.AnyOf, nil
}

type ConsentAuthorization interface {
	CanCurrentActorSubmitPrivacyConsent(context.Context, string) (bool, error)
}

type RegionSecurity interface{ Enabled() bool }
