package security

import (
	"context"
	"strings"
	"time"

	"go.mongodb.org/mongo-driver/v2/bson"
	"go.mongodb.org/mongo-driver/v2/mongo"

	store "github.com/fssrepository/myscoutee-base/server/go/common/mongo"
	"github.com/fssrepository/myscoutee-base/server/go/common/util"
	"github.com/fssrepository/myscoutee-base/server/go/domain/access/document"
)

// The caller supplies resource-specific facts. Unknown conditions disable the
// policy, including when a different condition in anyOf would have matched.
func Allows(ctx context.Context, db *mongo.Database, key, actor, subject, resource string, facts map[string]bool) (bool, error) {
	if key == "" || subject == "" || resource == "" {
		return false, nil
	}
	policy, err := store.One[document.AccessPolicyDefinition](db.Collection(document.AccessPolicyDefinitionCollection).FindOne(ctx, bson.M{"policyKey": key}))
	if err != nil || policy == nil {
		return false, err
	}
	if policy.ResourceType == "" || policy.Permission == "" {
		return false, nil
	}
	switch strings.ToLower(strings.TrimSpace(policy.Status)) {
	case "inactive", "disabled", "d":
		return false, nil
	}
	grants, err := store.Find[document.AccessGrant](ctx, db.Collection(document.AccessGrantCollection), bson.M{"permission": policy.Permission, "resourceType": policy.ResourceType, "resourceId": resource, "subjectUserId": subject})
	if err != nil {
		return false, err
	}
	return evaluatePolicy(policy, grants, actor, subject, facts, time.Now()), nil
}

func evaluatePolicy(policy *document.AccessPolicyDefinition, grants []document.AccessGrant, actor, subject string, facts map[string]bool, now time.Time) bool {
	allow, deny := false, false
	for _, grant := range grants {
		if s := strings.TrimSpace(grant.ExpiresAtISO); s != "" {
			at := util.ParseExactInstant(s)
			if at == nil || at.Before(now) {
				continue
			}
		}
		switch strings.ToLower(strings.TrimSpace(grant.Effect)) {
		case "deny":
			deny = true
		case "allow":
			allow = true
		}
	}
	check := func(name string) (bool, bool) {
		switch name {
		case "actorMatchesSubject":
			return actor == subject, true
		case "actorDiffersFromSubject":
			return actor != "" && actor != subject, true
		case "noExplicitDeny":
			return !deny, true
		case "explicitAllow":
			return allow && !deny, true
		}
		v, ok := facts[name]
		return v, ok
	}
	for _, name := range policy.Required {
		v, known := check(name)
		if !known || !v {
			return false
		}
	}
	satisfies := len(policy.AnyOf) == 0
	for _, name := range policy.AnyOf {
		v, known := check(name)
		if !known {
			return false
		}
		satisfies = satisfies || v
	}
	return satisfies
}
