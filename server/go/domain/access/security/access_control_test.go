package security

import (
	"testing"
	"time"

	"github.com/fssrepository/myscoutee-base/server/go/domain/access/document"
	mt "github.com/fssrepository/myscoutee-base/server/go/internal/mongotest"
	"go.mongodb.org/mongo-driver/v2/bson"
)

func TestAccessGrantPrecedence(t *testing.T) {
	now := time.Date(2026, 12, 1, 10, 0, 0, 0, time.UTC)
	allow := document.AccessGrant{Effect: "allow"}
	deny := document.AccessGrant{Effect: "deny"}
	policy := &document.AccessPolicyDefinition{Required: []string{"explicitAllow"}}
	for _, tc := range []struct {
		name   string
		grants []document.AccessGrant
		want   bool
	}{
		{"missing grant", nil, false},
		{"permanent allow", []document.AccessGrant{allow}, true},
		{"deny last", []document.AccessGrant{allow, deny}, false},
		{"deny first", []document.AccessGrant{deny, allow}, false},
		{"expired deny", []document.AccessGrant{allow, {Effect: "deny", ExpiresAtISO: "2026-12-01T10:59:59+01:00"}}, true},
		{"active deny", []document.AccessGrant{allow, {Effect: "deny", ExpiresAtISO: "2026-12-01T11:00:01+01:00"}}, false},
		{"expired allow", []document.AccessGrant{{Effect: "allow", ExpiresAtISO: "2026-12-01T09:59:59Z"}}, false},
		{"invalid expiry", []document.AccessGrant{{Effect: "allow", ExpiresAtISO: "invalid"}}, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			if got := evaluatePolicy(policy, tc.grants, "alice", "alice", nil, now); got != tc.want {
				t.Fatalf("allowed = %t, want %t", got, tc.want)
			}
		})
	}
}

func TestPolicyRequiresSubjectAndKnownConditions(t *testing.T) {
	for _, tc := range []struct {
		name, actor string
		anyOf       []string
		grants      []document.AccessGrant
		want        bool
	}{
		{"own profile", "alice", nil, nil, true},
		{"ownership explicitly denied", "alice", nil, []document.AccessGrant{{Effect: "deny"}}, false},
		{"member", "alice", []string{"manager", "member"}, nil, true},
		{"unmet alternatives", "alice", []string{"manager", "explicitAllow"}, nil, false},
		{"unknown condition after matching one", "alice", []string{"member", "unknown"}, nil, false},
		{"membership cannot replace identity", "other", []string{"member"}, nil, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			policy := &document.AccessPolicyDefinition{Required: []string{"actorMatchesSubject", "noExplicitDeny"}, AnyOf: tc.anyOf}
			facts := map[string]bool{"manager": false, "member": true}
			if got := evaluatePolicy(policy, tc.grants, tc.actor, "alice", facts, time.Time{}); got != tc.want {
				t.Fatalf("allowed = %t, want %t", got, tc.want)
			}
		})
	}
}

func TestIncompleteAndDisabledPoliciesNeverQueryGrants(t *testing.T) {
	ctx := t.Context()
	for _, args := range [][3]string{{"", "s", "r"}, {"key", "", "r"}, {"key", "s", ""}} {
		if ok, err := Allows(ctx, nil, args[0], "actor", args[1], args[2], nil); ok || err != nil {
			t.Fatal(args, err)
		}
	}
	for _, policy := range []bson.M{{}, {"resourceType": "team"}, {"resourceType": "team", "permission": "edit", "status": " D "}} {
		f := mt.New(t, mt.Rows("accessPolicyDefinitions", policy))
		if ok, err := Allows(ctx, f.DB, "edit", "actor", "subject", "resource", nil); ok || err != nil || len(f.Commands) != 1 {
			t.Fatal(policy, err)
		}
	}
	for _, rule := range []string{"actorDiffersFromSubject", "unknown"} {
		p := document.AccessPolicyDefinition{Required: []string{rule}}
		for _, actor := range []string{"", "s", "a"} {
			if evaluatePolicy(&p, nil, actor, "s", nil, time.Now()) != (rule == "actorDiffersFromSubject" && actor == "a") {
				t.Fatal(rule, actor)
			}
		}
	}
}
