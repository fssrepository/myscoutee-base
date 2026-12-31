package api

import (
	"context"
	"errors"
	"testing"
)

func TestRequirementShortCircuitsWithoutSkippingErrors(t *testing.T) {
	failed := errors.New("policy unavailable")
	for _, tc := range []struct {
		name                  string
		anyOf, optional, skip bool
		results               string
		want                  bool
		calls                 int
		err                   error
	}{
		{"all", false, false, false, "yy", true, 2, nil},
		{"first denial", false, false, false, "ne", false, 1, nil},
		{"first grant", true, false, false, "ye", true, 1, nil},
		{"all denied", true, false, false, "nn", false, 2, nil},
		{"unavailable", true, false, false, "ney", false, 2, failed},
		{"optional", false, true, true, "e", true, 0, nil},
		{"optional still checked", false, true, false, "n", false, 1, nil},
		{"mandatory", false, false, true, "n", false, 1, nil},
		{"no policies", false, false, false, "", false, 0, nil},
	} {
		t.Run(tc.name, func(t *testing.T) {
			r := Requirement{AnyOf: tc.anyOf, SkipWhenAuthenticationOptional: tc.skip}
			for _, key := range tc.results {
				r.Policies = append(r.Policies, Policy{string(key), " a ", " b ", " room "})
			}
			calls := 0
			ok, err := r.Allows(t.Context(), tc.optional, func(_ context.Context, p Policy) (bool, error) {
				calls++
				if p.Actor != "a" || p.Subject != "b" || p.ResourceID != "room" {
					t.Fatal(p)
				}
				if p.Key == "e" {
					return false, failed
				}
				return p.Key == "y", nil
			})
			if ok != tc.want || err != tc.err || calls != tc.calls {
				t.Fatal(ok, err, calls)
			}
		})
	}
	if ok, err := (Requirement{Policies: []Policy{{Key: "required"}}}).Allows(t.Context(), false, nil); ok || err != nil {
		t.Fatal("missing evaluator")
	}
}
