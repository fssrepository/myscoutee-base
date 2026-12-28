package service

import (
	"cmp"
	"time"

	"go.mongodb.org/mongo-driver/v2/bson"

	"github.com/fssrepository/myscoutee-base/server/go/common/util"
)

func statusCode(profile, fallback string) string {
	switch profile {
	case "deleted":
		return "D"
	case "blocked":
		return "B"
	case "public", "onboarding":
		return "A"
	case "inactive":
		return "I"
	case "friends only":
		return "F"
	}
	return cmp.Or(fallback, "A")
}

func ProfileState(current, requested bson.M) bson.M {
	next := field(requested, "profileStatus")
	prior := field(current, "previousProfileStatus")
	code := field(current, "status")
	if next == "" {
		next = ProfileStatus(code, field(current, "profileStatus"))
	}
	if next == "deleted" {
		prior = cmp.Or(field(requested, "previousProfileStatus"), ProfileStatus(code, field(current, "profileStatus")))
	} else if code == "D" {
		prior = ""
	}
	code = statusCode(next, code)
	status := ProfileStatus(code, next)
	var deleted any
	if status == "deleted" || status == "onboarding" {
		when := cmp.Or(field(requested, "deletedAtIso"), field(current, "deletedAtIso"))
		if when == "" && (status == "onboarding" || current == nil) {
			when = util.ISO(time.Now())
		}
		if when != "" {
			deleted = when
		}
	}
	return bson.M{"status": code, "profileStatus": status, "previousProfileStatus": prior, "deletedAtIso": deleted, "accountPurgePendingCounterTracked": deleted != nil}
}
